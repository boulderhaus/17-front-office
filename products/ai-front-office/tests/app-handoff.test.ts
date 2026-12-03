import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";
import { HANDOFF_TTL_MS, createHandoff, handoffDoneUrl, handoffReturn, isHandoffState, spendHandoff } from "../src/http/app-handoff.js";
import { mintOwnerSession } from "../src/security/owner-auth.js";
import { readSheetReturn } from "../web/src/lib/sheet-return.js";
import { startSignup } from "./signup-steps.js";
import { withCatalogPrices } from "./support/stripe-prices.js";

/**
 * The iPhone app's checkout and billing sheet (walk 12-02): a one-time handoff from the signed-in app, Stripe Checkout
 * returning through /handoff/done with the app's own state, and the billing pages signed in inside the sheet only.
 * Account deletion cancels the plan itself. Stripe is a fake: nothing leaves the process.
 */
const STRIPE_ENV = { STRIPE_SECRET_KEY: "sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_WEBHOOK_SECRET: "whsec_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_PRICE_ID_SOLO: "price_solo_synthetic" };
const STATE = "0123456789abcdef0123456789abcdef";
const NOW = new Date("2026-12-03T15:00:00.000Z");

let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

function fakeStripe() {
  const calls: Array<{ method: string; path: string; body: URLSearchParams }> = [];
  let sessions = 0;
  let cancelRefused = false;
  const fetcher = withCatalogPrices((async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = new URLSearchParams(init?.body instanceof URLSearchParams ? init.body.toString() : typeof init?.body === "string" ? init.body : "");
    const path = url.replace("https://api.stripe.com/v1/", "");
    calls.push({ method, path, body });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    if (method === "POST" && path === "checkout/sessions") { sessions += 1; return json({ id: `cs_synthetic_${sessions}`, url: `https://checkout.stripe.com/c/pay/cs_synthetic_${sessions}` }); }
    if (method === "POST" && /^checkout\/sessions\/cs_synthetic_\d+\/expire$/.test(path)) return json({ id: path.split("/")[2], status: "expired" });
    if (method === "DELETE" && path === "subscriptions/sub_synthetic") return cancelRefused ? json({ error: { message: "synthetic refusal" } }, 500) : json({ id: "sub_synthetic", status: "canceled" });
    throw new Error(`Unexpected Stripe request in test: ${method} ${url}`);
  }) as typeof fetch);
  return { calls, fetcher, refuseCancel: () => { cancelRefused = true; } };
}

async function start(options: { stripe?: boolean } = {}) {
  const store = new InMemoryStore();
  await store.saveConfig(createDemoConfig());
  const stripe = fakeStripe();
  const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "https://callotto.example", ...(options.stripe === false ? {} : STRIPE_ENV) });
  server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: { now: () => NOW }, integrations: {}, logger: () => undefined, fetcher: stripe.fetcher }));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  // A new owner through sign-up (with a mobile), signed in on "the app".
  const { cookie: pending, email } = await startSignup(baseUrl);
  const made = await fetch(`${baseUrl}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie: pending }, body: new URLSearchParams({ businessName: "Synthetic Air", phone: "(555) 555-0123", plan: "solo" }) });
  const cookie = made.headers.getSetCookie().find((value) => value.startsWith("afo_owner="))!.split(";")[0]!;
  const { csrf } = await (await fetch(`${baseUrl}/api/app/dashboard`, { headers: { cookie } })).json() as { csrf: string };
  const account = (await store.getOwnerAccountByEmail(email))!;
  stripe.calls.length = 0;
  const handoff = (next: string, extra: Record<string, unknown> = {}) => fetch(`${baseUrl}/api/app/handoff`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ next, ...extra }) });
  const open = async (next: string, extra: Record<string, unknown> = {}) => {
    const { url } = await (await handoff(next, extra)).json() as { url: string };
    // The sheet has no cookies: it is a different browser.
    return fetch(`${baseUrl}${new URL(url).pathname}${new URL(url).search}&state=${STATE}`, { redirect: "manual" });
  };
  return { baseUrl, store, stripe, cookie, csrf, account, handoff, open, env };
}

describe("handoff pieces", () => {
  it("the state is 32 lowercase hex characters, nothing else", () => {
    expect(isHandoffState(STATE)).toBe(true);
    for (const bad of [null, undefined, "", STATE.toUpperCase(), `${STATE}0`, STATE.slice(1), "zz".repeat(16), `${STATE.slice(0, 31)}"`]) expect(isHandoffState(bad)).toBe(false);
  });

  it("the return link is callotto://checkout or billing with the state, a Stripe session and an /app page only", () => {
    expect(handoffReturn({ kind: "checkout", status: "success", state: STATE, sessionId: "cs_test_123" })).toBe(`callotto://checkout/done?status=success&state=${STATE}&session_id=cs_test_123`);
    expect(handoffReturn({ kind: "billing", status: "done", state: STATE })).toBe(`callotto://billing/done?status=done&state=${STATE}`);
    // Not a Stripe session id, not an app page: left out.
    expect(handoffReturn({ kind: "checkout", status: "success", state: STATE, sessionId: "javascript:alert(1)", to: "https://evil.example/app" })).toBe(`callotto://checkout/done?status=success&state=${STATE}`);
    expect(handoffReturn({ kind: "checkout", status: "done", state: STATE, to: "/app/settings/alerts?mobile=required" })).toContain("to=%2Fapp%2Fsettings%2Falerts%3Fmobile%3Drequired");
    expect(handoffDoneUrl("https://callotto.co/", "checkout", "success", STATE)).toBe(`https://callotto.co/handoff/done?kind=checkout&status=success&state=${STATE}&session_id={CHECKOUT_SESSION_ID}`);
    expect(handoffDoneUrl("https://callotto.co", "checkout", "cancel", STATE)).toBe(`https://callotto.co/handoff/done?kind=checkout&status=cancel&state=${STATE}`);
  });

  it("the app reads only its own return links; anything else is the sheet closing", () => {
    expect(readSheetReturn(`callotto://checkout/done?status=success&state=${STATE}&session_id=cs_test_9`)).toEqual({ status: "success", sessionId: "cs_test_9", to: null });
    expect(readSheetReturn(`callotto://checkout/done?status=done&state=${STATE}&to=%2Fapp%2Fsettings%2Falerts%3Fmobile%3Drequired`)).toEqual({ status: "done", sessionId: null, to: "/app/settings/alerts?mobile=required" });
    expect(readSheetReturn(`callotto://billing/done?status=cancel&state=${STATE}`)).toMatchObject({ status: "cancel" });
    for (const other of [null, "", "callotto://evil/done?status=success", "https://callotto.co/handoff/done?status=success", "callotto://checkout/done?status=paid", "not a url"]) {
      expect(readSheetReturn(other)).toEqual({ status: "closed", sessionId: null, to: null });
    }
    // A session id or a page that isn't ours is dropped, never followed.
    expect(readSheetReturn("callotto://checkout/done?status=done&to=https%3A%2F%2Fevil.example&session_id=javascript%3Ax")).toEqual({ status: "done", sessionId: null, to: null });
  });

  it("a handoff is spent once, and not after two minutes", async () => {
    const store = new InMemoryStore();
    const token = await createHandoff(store, { accountId: "a1", tenantId: "t1", next: "billing", now: NOW });
    expect(await spendHandoff(store, token, NOW)).toMatchObject({ accountId: "a1", tenantId: "t1", next: "billing" });
    expect(await spendHandoff(store, token, NOW)).toBeNull();
    const late = await createHandoff(store, { accountId: "a1", tenantId: "t1", next: "billing", now: NOW });
    expect(await spendHandoff(store, late, new Date(NOW.getTime() + HANDOFF_TTL_MS + 1))).toBeNull();
    expect(await spendHandoff(store, "not-a-token", NOW)).toBeNull();
  });
});

describe("the app's checkout sheet", () => {
  it("opens Stripe Checkout whose success and cancel pages carry the app's state back to callotto://", async () => {
    const app = await start();
    const sheet = await app.open("checkout", { plan: "solo" });
    expect(sheet.status).toBe(303);
    expect(sheet.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_synthetic_\d+$/);
    const created = app.stripe.calls.find((call) => call.method === "POST" && call.path === "checkout/sessions")!;
    expect(created.body.get("success_url")).toBe(`https://callotto.example/handoff/done?kind=checkout&status=success&state=${STATE}&session_id={CHECKOUT_SESSION_ID}`);
    expect(created.body.get("cancel_url")).toBe(`https://callotto.example/handoff/done?kind=checkout&status=cancel&state=${STATE}`);
    // Stripe's success page, then the app's return link.
    const done = await fetch(`${app.baseUrl}/handoff/done?kind=checkout&status=success&state=${STATE}&session_id=cs_synthetic_1`, { redirect: "manual" });
    expect(done.headers.get("location")).toBe(`callotto://checkout/done?status=success&state=${STATE}&session_id=cs_synthetic_1`);
    const cancelled = await fetch(`${app.baseUrl}/handoff/done?kind=checkout&status=cancel&state=${STATE}`, { redirect: "manual" });
    expect(cancelled.headers.get("location")).toBe(`callotto://checkout/done?status=cancel&state=${STATE}`);
  });

  it("never hands the web card step's open session to the app, or the app's to the web", async () => {
    const app = await start();
    // Sign-up left a session open for the web card step: the app's sheet gets its own (the old one is expired first).
    await app.open("checkout", { plan: "solo" });
    expect(app.stripe.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST checkout/sessions/cs_synthetic_1/expire", "POST checkout/sessions"]);
  });

  it("a handoff works once, only with a state, and never for another shop's account", async () => {
    const app = await start();
    const { url } = await (await app.handoff("checkout")).json() as { url: string };
    const path = `${new URL(url).pathname}${new URL(url).search}`;
    // No state: refused and not spent; a bad state likewise.
    expect((await fetch(`${app.baseUrl}${path}`, { redirect: "manual" })).status).toBe(410);
    expect((await fetch(`${app.baseUrl}${path}&state=NOTHEX`, { redirect: "manual" })).status).toBe(410);
    expect((await fetch(`${app.baseUrl}${path}&state=${STATE}`, { redirect: "manual" })).status).toBe(303);
    // Spent.
    const again = await fetch(`${app.baseUrl}${path}&state=${STATE}`, { redirect: "manual" });
    expect(again.status).toBe(410);
    expect(await again.text()).toContain("This link has expired");
    // A handoff saved for an account that isn't in that shop.
    const forged = await createHandoff(app.store, { accountId: app.account.id, tenantId: "someone-else", next: "billing", now: NOW });
    expect((await fetch(`${app.baseUrl}/handoff?token=${forged}&state=${STATE}`, { redirect: "manual" })).status).toBe(410);
  });

  it("the return page accepts only checkout or billing, a known status and a real state", async () => {
    const app = await start();
    for (const query of [`kind=evil&status=success&state=${STATE}`, `kind=checkout&status=paid&state=${STATE}`, "kind=checkout&status=success&state=abc", `kind=checkout&status=success`]) {
      const refused = await fetch(`${app.baseUrl}/handoff/done?${query}`, { redirect: "manual" });
      expect(refused.status).toBe(400);
      expect(refused.headers.get("location")).toBeNull();
    }
  });

  it("nothing to pay (checkout not set up) goes straight back to the app's card step", async () => {
    const app = await start({ stripe: false });
    const sheet = await app.open("checkout");
    expect(sheet.headers.get("location")).toBe(`callotto://checkout/done?status=done&state=${STATE}&to=%2Fapp%2Fstart`);
  });

  it("already paid, or a payment still processing, goes back to the app; the sheet never opens one of our own pages", async () => {
    const subscription = { providerCustomerId: "cus_synthetic", providerSubscriptionId: "sub_synthetic", currentPeriodEnd: "2026-12-30T00:00:00.000Z", providerEventCreatedAt: NOW.toISOString(), createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() };
    const paid = await start();
    await paid.store.saveSubscription({ ...subscription, tenantId: paid.account.tenantId, status: "active" });
    expect((await paid.open("checkout")).headers.get("location")).toBe(`callotto://checkout/done?status=done&state=${STATE}&to=%2Fapp%2Fstart`);
    expect(paid.stripe.calls.filter((call) => call.path === "checkout/sessions")).toEqual([]);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    const processing = await start();
    await processing.store.saveSubscription({ ...subscription, tenantId: processing.account.tenantId, status: "incomplete" });
    expect((await processing.open("checkout")).headers.get("location")).toBe(`callotto://checkout/done?status=done&state=${STATE}&to=%2Fapp%2Fstart%3Fcheckout%3Dprocessing`);
  });

  it("billing and add-ons open signed in inside the sheet only, on the web page that changes them", async () => {
    const app = await start();
    for (const [next, page] of [["billing", "/app/settings/plan"], ["chase", "/app/settings/answering#chase"], ["recordings", "/app/settings/business#call-recordings"]] as const) {
      const sheet = await app.open(next);
      expect(sheet.status).toBe(303);
      expect(sheet.headers.get("location")).toBe(page);
      const signedIn = sheet.headers.getSetCookie().find((value) => value.startsWith("afo_owner="));
      expect(signedIn).toBeTruthy();
      // That sign-in is a real one for this owner.
      const dashboard = await fetch(`${app.baseUrl}/api/app/dashboard`, { headers: { cookie: signedIn!.split(";")[0]! } });
      expect(dashboard.status).toBe(200);
    }
    expect(app.stripe.calls).toEqual([]);
  });

  it("asking needs the app's own sign-in and CSRF, and an owner (never a teammate)", async () => {
    const app = await start();
    const noCsrf = await fetch(`${app.baseUrl}/api/app/handoff`, { method: "POST", headers: { cookie: app.cookie, "content-type": "application/json" }, body: JSON.stringify({ next: "billing" }) });
    expect(noCsrf.status).toBe(403);
    const unknown = await app.handoff("anything");
    expect(unknown.status).toBe(400);
    const mateId = randomUUID();
    const mate = { id: mateId, tenantId: app.account.tenantId, email: `mate-${mateId.slice(0, 6)}@example.test`, displayName: "Mate", passwordHash: "synthetic", role: "member" as const, status: "active" as const, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() };
    await app.store.createTeamAccount(mate);
    const mateCookie = `afo_owner=${mintOwnerSession(mate, app.env.SESSION_SIGNING_KEY!, NOW.getTime())}`;
    const { csrf } = await (await fetch(`${app.baseUrl}/api/app/dashboard`, { headers: { cookie: mateCookie } })).json() as { csrf: string };
    const asMate = await fetch(`${app.baseUrl}/api/app/handoff`, { method: "POST", headers: { cookie: mateCookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ next: "billing" }) });
    expect(asMate.status).toBe(403);
  });
});

describe("sign-up in the app", () => {
  it("lands on the card step instead of sending the app's own view to Stripe; a browser still goes straight to Stripe", async () => {
    const app = await start();
    const appAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 CallOttoApp/1.0";
    const { cookie: pending } = await startSignup(app.baseUrl);
    const made = await fetch(`${app.baseUrl}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie: pending, "user-agent": appAgent }, body: new URLSearchParams({ businessName: "Synthetic Plumbing", phone: "(555) 555-0124", plan: "solo" }) });
    expect(made.status).toBe(303);
    expect(made.headers.get("location")).toBe("/app/start");
    expect(app.stripe.calls).toEqual([]);
  });
});

describe("account deletion cancels the plan itself (walk 12-02, App Review 5.1.1(v))", () => {
  const subscribe = (store: InMemoryStore, tenantId: string) => store.saveSubscription({ tenantId, providerCustomerId: "cus_synthetic", providerSubscriptionId: "sub_synthetic", status: "active", currentPeriodEnd: "2026-12-30T00:00:00.000Z", providerEventCreatedAt: NOW.toISOString(), createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() });
  const remove = (app: Awaited<ReturnType<typeof start>>) => fetch(`${app.baseUrl}/app/account/delete`, { method: "POST", redirect: "manual", headers: { cookie: app.cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: app.csrf, confirm: "DELETE", password: "synthetic-pass-1" }) });

  it("a paying owner's delete cancels the Stripe subscription at once, then deletes; never 'cancel first'", async () => {
    const app = await start();
    await subscribe(app.store, app.account.tenantId);
    const deleted = await remove(app);
    expect(deleted.status).toBe(303);
    expect(app.stripe.calls.map((call) => `${call.method} ${call.path}`)).toContain("DELETE subscriptions/sub_synthetic");
    expect(await app.store.getOwnerAccountByEmail(app.account.email)).toBeNull();
  });

  it("if Stripe won't cancel, nothing is deleted and the owner is told to try again", async () => {
    const app = await start();
    await subscribe(app.store, app.account.tenantId);
    app.stripe.refuseCancel();
    const refused = await remove(app);
    expect(refused.status).toBe(502);
    expect(await refused.text()).toContain("We couldn’t cancel your plan. Nothing was deleted");
    expect(await app.store.getOwnerAccountByEmail(app.account.email)).not.toBeNull();
    expect((await app.store.getSubscription(app.account.tenantId))?.status).toBe("active");
  });
});
