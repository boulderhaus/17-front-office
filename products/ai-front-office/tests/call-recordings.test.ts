import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { StripeBillingClient } from "../src/adapters/stripe.js";
import { DataDeletionService } from "../src/application/data-deletion.js";
import { runRetentionCycle } from "../src/application/retention.js";
import { loadEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { CallRecord } from "../src/domain/models.js";
import { renderMarketing } from "../src/admin/marketing.js";
import { renderPrivacy } from "../src/admin/render.js";
import { createRequestHandler } from "../src/http/app.js";
import { mintOwnerSession, ownerSessionCookie } from "../src/security/owner-auth.js";

// Synthetic ids and 555-01xx numbers only; no real Stripe or Telnyx call is made.
const now = new Date("2026-12-02T15:00:00.000Z");
const SESSION_KEY = "session-signing-key-abcdefghijklmnopqrstuvwxyz";

/** A fake Stripe: one subscription with the plan item and (optionally) the retired boost's item. */
function fakeStripe(options: { boost?: boolean } = {}) {
  const items = [{ id: "si_plan", price: { id: "price_solo_synthetic" } }, ...(options.boost ? [{ id: "si_boost", price: { id: "price_boost_synthetic" } }] : [])];
  const requests: Array<{ method: string; path: string; body: string }> = [];
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("https://api.stripe.com/v1/")) return new Response("{}", { status: 404 });
    const path = url.slice("https://api.stripe.com/v1/".length);
    const method = init?.method ?? "GET";
    requests.push({ method, path, body: String(init?.body ?? "") });
    if (method === "GET" && path.startsWith("subscriptions/sub_synthetic")) return Response.json({ id: "sub_synthetic", items: { data: items } });
    if (method === "POST" && path === "subscription_items") {
      const price = new URLSearchParams(String(init?.body)).get("price")!;
      items.push({ id: "si_recordings", price: { id: price } });
      return Response.json({ id: "si_recordings" });
    }
    if (method === "DELETE" && path.startsWith("subscription_items/")) {
      const id = decodeURIComponent(path.slice("subscription_items/".length));
      items.splice(items.findIndex((item) => item.id === id), 1);
      return Response.json({ id, deleted: true });
    }
    return Response.json({ error: { message: "unexpected" } }, { status: 400 });
  }) as typeof fetch;
  return { fetcher, items, requests };
}

describe("call recordings add-on: Stripe", () => {
  it("adds and removes its own item, never touching the plan or the old boost", async () => {
    const stripe = fakeStripe({ boost: true });
    const client = new StripeBillingClient("sk_test_synthetic_key_0000", { base: "price_solo_synthetic", unlimited: { solo: "price_boost_synthetic" }, recordings: "price_recordings_synthetic" }, stripe.fetcher);
    expect(await client.setRecordingsAddOn("sub_synthetic", true)).toEqual({ changed: true });
    expect(await client.setRecordingsAddOn("sub_synthetic", true)).toEqual({ changed: false });
    expect(stripe.items.map((item) => item.id)).toEqual(["si_plan", "si_boost", "si_recordings"]);
    const added = stripe.requests.find((request) => request.path === "subscription_items")!;
    expect(new URLSearchParams(added.body).get("price")).toBe("price_recordings_synthetic");
    expect(await client.setRecordingsAddOn("sub_synthetic", false)).toEqual({ changed: true });
    expect(await client.setRecordingsAddOn("sub_synthetic", false)).toEqual({ changed: false });
    expect(stripe.items.map((item) => item.id)).toEqual(["si_plan", "si_boost"]);
    // Nothing else was written: only the recordings item was added and removed.
    expect(stripe.requests.filter((request) => request.method !== "GET").map((request) => `${request.method} ${request.path}`)).toEqual(["POST subscription_items", "DELETE subscription_items/si_recordings"]);
    // Not sold here: refuses rather than guessing a price.
    await expect(new StripeBillingClient("sk_test_synthetic_key_0000", { base: "price_solo_synthetic" }, stripe.fetcher).setRecordingsAddOn("sub_synthetic", true)).rejects.toThrow("not configured");
  });
});

describe("call recordings add-on: Settings", () => {
  let server: Server | null = null;
  afterEach(async () => { if (server) await new Promise<void>((resolve) => server!.close(() => resolve())); server = null; });

  async function shop(options: { recordingsPrice?: boolean; subscribed?: boolean } = {}) {
    const stripe = fakeStripe({ boost: true });
    const env = loadEnvironment({
      NODE_ENV: "production", DEMO_MODE: "false", PUBLIC_BASE_URL: "https://front-office.example",
      ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", SESSION_SIGNING_KEY: SESSION_KEY,
      DATABASE_URL: "postgresql://synthetic", DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
      STRIPE_SECRET_KEY: "sk_test_synthetic_key_0000", STRIPE_WEBHOOK_SECRET: "whsec_synthetic_secret_0000", STRIPE_PRICE_ID_SOLO: "price_solo_synthetic",
      STRIPE_PRICE_ID_UNLIMITED_SOLO: "price_boost_synthetic",
      ...(options.recordingsPrice === false ? {} : { STRIPE_PRICE_ID_RECORDINGS: "price_recordings_synthetic" }),
    });
    const store = new InMemoryStore();
    const tenantId = `shop_${randomUUID()}`;
    const account = { id: randomUUID(), tenantId, email: "owner@example.test", displayName: "Sam Owner", passwordHash: "synthetic", role: "owner" as const, status: "active" as const, createdAt: now.toISOString(), updatedAt: now.toISOString() };
    await store.createOwnerWorkspace({ account, config: { ...createDemoConfig(tenantId), unlimitedCalls: true }, ownerPhone: "+15555550100" });
    if (options.subscribed !== false) {
      await store.saveSubscription({ tenantId, providerCustomerId: "cus_synthetic", providerSubscriptionId: "sub_synthetic", status: "active", currentPeriodEnd: "2026-12-30T00:00:00.000Z", providerEventCreatedAt: now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString() });
    }
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: { now: () => now }, integrations: {}, logger: () => undefined, fetcher: stripe.fetcher }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    const base = `http://127.0.0.1:${address.port}`;
    const cookie = ownerSessionCookie(mintOwnerSession(account, SESSION_KEY, now.getTime()), false).split(";")[0]!;
    const settings = async () => await (await fetch(`${base}/api/app/settings`, { headers: { cookie } })).json() as { csrf: string; recordings: { available: boolean; on: boolean; priceCents: number; keepDays: number } };
    const csrf = (await settings()).csrf;
    const toggle = (on: boolean) => fetch(`${base}/api/app/recordings`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ on }) });
    return { store, tenantId, stripe, settings, toggle, base, cookie };
  }

  it("is off by default; on adds the add-on then records; off stops recording then removes it; the boost is untouched", async () => {
    const { store, tenantId, stripe, settings, toggle } = await shop();
    expect((await settings()).recordings).toEqual({ available: true, on: false, priceCents: 2_000, keepDays: 90 });
    expect((await store.getConfig(tenantId)).callRecordings).toBe(false);
    expect(await (await toggle(true)).json()).toMatchObject({ recordings: { on: true } });
    expect((await store.getConfig(tenantId)).callRecordings).toBe(true);
    expect(stripe.items.map((item) => item.id)).toEqual(["si_plan", "si_boost", "si_recordings"]);
    // A settings save never changes it (it isn't in the form).
    expect((await store.getConfig(tenantId)).unlimitedCalls).toBe(true);
    expect(await (await toggle(false)).json()).toMatchObject({ recordings: { on: false } });
    expect((await store.getConfig(tenantId)).callRecordings).toBe(false);
    expect(stripe.items.map((item) => item.id)).toEqual(["si_plan", "si_boost"]);
    expect((await store.getConfig(tenantId)).unlimitedCalls).toBe(true);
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
