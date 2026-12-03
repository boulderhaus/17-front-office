import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";
import { HANDOFF_TTL_MS, createHandoff, handoffDoneUrl, handoffReturn, isHandoffState, spendHandoff } from "../src/http/app-handoff.js";
import { createHmac, randomUUID as uuid } from "node:crypto";
import { BILLING_SESSION_TTL_SECONDS, mintBillingSession, mintOwnerSession, verifyBillingSession, verifyOwnerSession } from "../src/security/owner-auth.js";
import { payLabel } from "../web/src/lib/sheet-return.js";
import { readSheetMode, sheetDoneHref, sheetRedirect } from "../web/src/lib/sheet-mode.js";
import { CallService } from "../src/application/call-service.js";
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
const PERIOD_END = Math.floor(Date.parse("2027-01-03T15:00:00.000Z") / 1_000);

let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

function fakeStripe() {
  const calls: Array<{ method: string; path: string; body: URLSearchParams }> = [];
  let sessions = 0;
  let cancelRefused = false;
  let checkoutRefused = false;
  let paid: { sessionId: string; tenantId: string } | null = null;
  const fetcher = withCatalogPrices((async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = new URLSearchParams(init?.body instanceof URLSearchParams ? init.body.toString() : typeof init?.body === "string" ? init.body : "");
    const path = url.replace("https://api.stripe.com/v1/", "");
    calls.push({ method, path, body });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    if (method === "POST" && path === "checkout/sessions" && checkoutRefused) return json({ error: { type: "api_error", message: "synthetic outage" } }, 500);
    if (method === "POST" && path === "checkout/sessions") { sessions += 1; return json({ id: `cs_synthetic_${sessions}`, url: `https://checkout.stripe.com/c/pay/cs_synthetic_${sessions}` }); }
    if (method === "POST" && /^checkout\/sessions\/cs_synthetic_\d+\/expire$/.test(path)) return json({ id: path.split("/")[2], status: "expired" });
    // A checkout that was paid (set by the test): the lookups the return page makes to confirm it.
    if (method === "GET" && paid && path === `checkout/sessions/${paid.sessionId}`) return json({ id: paid.sessionId, status: "complete", payment_status: "paid", client_reference_id: paid.tenantId, subscription: "sub_paid_synthetic" });
    if (method === "GET" && paid && path === "subscriptions/sub_paid_synthetic") return json({ id: "sub_paid_synthetic", status: "active", customer: "cus_synthetic", metadata: {}, cancel_at_period_end: false, current_period_end: PERIOD_END, items: { data: [{ id: "si_plan", price: { id: "price_solo_synthetic" }, current_period_end: PERIOD_END }] } });
    if (method === "DELETE" && path === "subscriptions/sub_synthetic") return cancelRefused ? json({ error: { message: "synthetic refusal" } }, 500) : json({ id: "sub_synthetic", status: "canceled" });
    throw new Error(`Unexpected Stripe request in test: ${method} ${url}`);
  }) as typeof fetch);
  return { calls, fetcher, refuseCancel: () => { cancelRefused = true; }, refuseCheckout: () => { checkoutRefused = true; }, pay: (sessionId: string, tenantId: string) => { paid = { sessionId, tenantId }; } };
}

async function start(options: { stripe?: boolean; chase?: boolean } = {}) {
  const store = new InMemoryStore();
  await store.saveConfig(createDemoConfig());
  const stripe = fakeStripe();
  const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "https://callotto.example", ...(options.stripe === false ? {} : STRIPE_ENV), ...(options.chase ? { CHASE_ENABLED: "true" } : {}) });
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
  const open = async (next: string, extra: Record<string, unknown> = {}, via?: "safari") => {
    const { url } = await (await handoff(next, extra)).json() as { url: string };
    // Safari (or build 2's sheet) has no cookies of the app's: it is a different browser.
    return fetch(`${baseUrl}${new URL(url).pathname}${new URL(url).search}${via ? `&via=${via}` : ""}&state=${STATE}`, { redirect: "manual" });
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

  it("billing and add-ons open under a billing-only session, on that one page", async () => {
    const app = await start();
    for (const next of ["billing", "chase", "recordings"] as const) {
      const sheet = await app.open(next, {}, "safari");
      expect(sheet.status).toBe(303);
      expect(sheet.headers.get("location")).toBe(`/app/sheet/${next}`);
      const cookies = sheet.headers.getSetCookie();
      // Its own cookie, 30 minutes: never the owner's sign-in cookie, so it can't replace or downgrade one.
      expect(cookies.some((value) => value.startsWith("afo_owner="))).toBe(false);
      const billing = cookies.find((value) => value.startsWith("afo_billing="))!;
      expect(billing).toContain("Max-Age=1800");
      expect(billing).toContain("HttpOnly");
      const cookie = billing.split(";")[0]!;
      // Its page, named for the account it's for.
      const sheetData = await fetch(`${app.baseUrl}/api/app/sheet`, { headers: { cookie, "x-callotto-billing": "1" } });
      expect(sheetData.status).toBe(200);
      expect((await sheetData.json() as { dashboard: { sheet: unknown } }).dashboard.sheet).toEqual({ page: next, state: STATE, via: "safari", email: app.account.email });
    }
    expect(app.stripe.calls).toEqual([]);
  });

  it("a plan started on the billing page comes back to that page and is confirmed there, webhook or not", async () => {
    const app = await start();
    const billing = (await app.open("billing")).headers.getSetCookie().find((value) => value.startsWith("afo_billing="))!.split(";")[0]!;
    const sheetCsrf = (await (await fetch(`${app.baseUrl}/api/app/sheet`, { headers: { cookie: billing, "x-callotto-billing": "1" } })).json() as { csrf: string }).csrf;
    // The plan page's own "Start your plan" button (its form carries ?as=billing).
    const started = await fetch(`${app.baseUrl}/app/billing/checkout?as=billing`, { method: "POST", redirect: "manual", headers: { cookie: billing, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: sheetCsrf, plan: "solo" }) });
    const sessionId = /cs_synthetic_\d+$/.exec(started.headers.get("location") ?? "")![0];
    const created = app.stripe.calls.find((call) => call.method === "POST" && call.path === "checkout/sessions")!;
    expect(created.body.get("success_url")).toBe("https://callotto.example/app/sheet/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}");
    // Paid at Stripe; no webhook has arrived.
    app.stripe.pay(sessionId, app.account.tenantId);
    const back = await fetch(`${app.baseUrl}/app/sheet/billing?checkout=success&session_id=${sessionId}`, { redirect: "manual", headers: { cookie: billing, accept: "text/html" } });
    expect(back.headers.get("location")).toBeNull();
    expect((await app.store.getSubscription(app.account.tenantId))?.status).toBe("active");
  });

  it("a billing session sees only its page; Stripe's returns land back on it; it is never renewed", async () => {
    const app = await start();
    const billing = (await app.open("billing")).headers.getSetCookie().find((value) => value.startsWith("afo_billing="))!.split(";")[0]!;
    const get = (path: string) => fetch(`${app.baseUrl}${path}`, { redirect: "manual", headers: { cookie: billing, accept: "text/html" } });
    expect((await get("/app/settings/plan?billing=back")).headers.get("location")).toBe("/app/sheet/billing?billing=back");
    expect((await get("/app/settings/plan?card=done&session_id=cs_synthetic_9")).headers.get("location")).toBe("/app/sheet/billing?card=done&session_id=cs_synthetic_9");
    for (const path of ["/app", "/app/jobs", "/app/settings", "/app/team", "/app/sheet/chase"]) {
      expect((await get(path)).headers.get("location")).toBe("/app/sheet/billing");
    }
    expect((await get("/app/sheet/billing")).headers.get("location")).toBeNull();
    const appAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 CallOttoApp/1.0";
    const renewed = await fetch(`${app.baseUrl}/api/app/sheet`, { headers: { cookie: billing, "x-callotto-billing": "1", "user-agent": appAgent } });
    expect(renewed.headers.getSetCookie()).toEqual([]);
  });

  it("sheet mode is the session's, never the address's: a browser keeps its whole app", async () => {
    const app = await start();
    const get = (path: string) => fetch(`${app.baseUrl}${path}`, { redirect: "manual", headers: { cookie: app.cookie, accept: "text/html" } });
    expect((await get("/app/sheet/billing")).headers.get("location")).toBe("/app/settings/plan");
    expect((await get(`/app/sheet/billing?state=${STATE}&sheet=1`)).headers.get("location")).toBe("/app/settings/plan");
    expect((await get("/app/sheet/chase")).headers.get("location")).toBe("/app/settings/answering#chase");
    expect((await get("/app/sheet/recordings")).headers.get("location")).toBe("/app/settings/business#call-recordings");
    expect((await get(`/app/settings/plan?sheet=billing&state=${STATE}`)).headers.get("location") ?? "").not.toContain("/app/sheet");
    const dashboard = await (await fetch(`${app.baseUrl}/api/app/dashboard?sheet=billing&state=${STATE}`, { headers: { cookie: app.cookie } })).json() as { sheet: unknown };
    expect(dashboard.sheet).toBeNull();
    // A sheet claim can't be written into a session by hand: the signature covers it.
    const [version, payload, signature] = decodeURIComponent(app.cookie.slice("afo_owner=".length)).split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")), sheet: { page: "billing", state: STATE } })).toString("base64url");
    expect(verifyOwnerSession(`${version}.${forged}.${signature}`, app.env.SESSION_SIGNING_KEY!, NOW.getTime())).toBeNull();
  });

  it("the web shows sheet mode only for the server's checked answer, and Done returns through /handoff/done", () => {
    const sheet = readSheetMode({ page: "billing", state: STATE })!;
    expect(sheetDoneHref(sheet)).toBe(`/handoff/done?kind=billing&status=done&state=${STATE}`);
    expect(sheetDoneHref(readSheetMode({ page: "billing", state: STATE, via: "safari", email: "a@b.example" })!)).toBe(`/handoff/done?kind=billing&status=done&state=${STATE}&via=safari`);
    for (const bad of [null, undefined, {}, { page: "settings", state: STATE }, { page: "billing", state: "abc" }, { page: "billing" }, "billing"]) expect(readSheetMode(bad)).toBeNull();
    // In the sheet: its own page stays, anything else goes back to it (Stripe's ?billing= kept).
    expect(sheetRedirect("/app/sheet/billing", "?billing=back", sheet)).toBeNull();
    expect(sheetRedirect("/app/settings/plan", "?billing=back", sheet)).toBe("/app/sheet/billing?billing=back");
    expect(sheetRedirect("/app", "", sheet)).toBe("/app/sheet/billing");
    // Outside it: a sheet address is the normal page; everything else is left alone.
    expect(sheetRedirect("/app/sheet/billing", "?state=x", null)).toBe("/app/settings/plan");
    expect(sheetRedirect("/app/settings/plan", "?sheet=1", null)).toBeNull();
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

describe("whatever goes wrong, the sheet shows a page with no way out of it (walk 12-03)", () => {
  const noLinks = (html: string) => {
    expect(html).not.toMatch(/<a[\s>]/i);
    expect(html).not.toMatch(/href=/i);
    expect(html).not.toMatch(/<form|<button/i);
  };

  it("Stripe failing to make the checkout: 'Checkout couldn't open', close and try again, and no claim about a charge", async () => {
    const app = await start();
    app.stripe.refuseCheckout();
    const sheet = await app.open("checkout", { plan: "solo" });
    expect(sheet.status).toBe(502);
    expect(sheet.headers.get("location")).toBeNull();
    const html = await sheet.text();
    expect(html).toContain("Checkout couldn’t open");
    expect(html).toContain("Close this window and try again from the app.");
    // An earlier checkout may have been paid with its webhook still on the way: this page can't know.
    expect(html).not.toMatch(/no charge/i);
    noLinks(html);
  });

  it("too many openings, an expired link and a bad return link: the same kind of page", async () => {
    const app = await start();
    const expired = await fetch(`${app.baseUrl}/handoff?token=${"x".repeat(43)}&state=${STATE}`, { redirect: "manual" });
    expect(expired.status).toBe(410);
    noLinks(await expired.text());
    const badReturn = await fetch(`${app.baseUrl}/handoff/done?kind=checkout&status=paid&state=${STATE}`, { redirect: "manual" });
    expect(badReturn.status).toBe(400);
    noLinks(await badReturn.text());
    let last: Response | null = null;
    for (let index = 0; index < 31; index += 1) last = await fetch(`${app.baseUrl}/handoff?token=${"y".repeat(43)}&state=${STATE}`, { redirect: "manual" });
    expect(last!.status).toBe(429);
    const html = await last!.text();
    expect(html).toContain("Too many tries");
    noLinks(html);
  });
});

describe("phase 3: money pages in real Safari, back by the 'Open Call Otto' page", () => {
  const links = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]!.replace(/&amp;/g, "&"));

  it("Checkout opened from Safari comes back to a page with one 'Open Call Otto' button carrying the state", async () => {
    const app = await start();
    const sheet = await app.open("checkout", { plan: "solo" }, "safari");
    expect(sheet.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    const created = app.stripe.calls.find((call) => call.method === "POST" && call.path === "checkout/sessions")!;
    expect(created.body.get("success_url")).toBe(`https://callotto.example/handoff/done?kind=checkout&status=success&state=${STATE}&via=safari&session_id={CHECKOUT_SESSION_ID}`);
    expect(created.body.get("cancel_url")).toBe(`https://callotto.example/handoff/done?kind=checkout&status=cancel&state=${STATE}&via=safari`);
    const paid = await fetch(`${app.baseUrl}/handoff/done?kind=checkout&status=success&state=${STATE}&via=safari&session_id=cs_synthetic_1`, { redirect: "manual" });
    expect(paid.status).toBe(200);
    const html = await paid.text();
    expect(html).toContain("Payment received.");
    // Walk 12-03: the button is the obvious next thing, and the words point at it.
    expect(html).toContain("One more tap: open Call Otto to turn on your line.");
    expect(html).toContain(">Open Call Otto</a>");
    expect(links(html)).toEqual([`callotto://checkout/done?status=success&state=${STATE}&session_id=cs_synthetic_1`]);
    expect(html).toContain('<script src="/assets/handoff-return.js" defer></script>');
    // Stripe's cancel return: the only place that says no charge was made.
    const cancelled = await (await fetch(`${app.baseUrl}/handoff/done?kind=checkout&status=cancel&state=${STATE}&via=safari`, { redirect: "manual" })).text();
    expect(cancelled).toContain("No charge was made.");
    expect(links(cancelled)).toEqual([`callotto://checkout/done?status=cancel&state=${STATE}`]);
    expect(html).not.toContain("No charge");
    // The script that tries the link once is served.
    const script = await fetch(`${app.baseUrl}/assets/handoff-return.js`);
    expect(script.status).toBe(200);
    expect(await script.text()).toContain('href.startsWith("callotto://")');
  });

  it("build 2's sheet (no via) still gets the redirect; a bad return is refused either way", async () => {
    const app = await start();
    const sheet = await fetch(`${app.baseUrl}/handoff/done?kind=checkout&status=success&state=${STATE}&session_id=cs_synthetic_1`, { redirect: "manual" });
    expect(sheet.status).toBe(303);
    expect(sheet.headers.get("location")).toBe(`callotto://checkout/done?status=success&state=${STATE}&session_id=cs_synthetic_1`);
    for (const query of [`kind=evil&status=success&state=${STATE}&via=safari`, `kind=checkout&status=paid&state=${STATE}&via=safari`, "kind=checkout&status=success&state=abc&via=safari"]) {
      const refused = await fetch(`${app.baseUrl}/handoff/done?${query}`, { redirect: "manual" });
      expect(refused.status).toBe(400);
      expect(links(await refused.text())).toEqual([]);
    }
  });

  it("nothing to pay, opened from Safari: the same page, never a bare redirect to the app", async () => {
    const app = await start({ stripe: false });
    const sheet = await app.open("checkout", {}, "safari");
    expect(sheet.status).toBe(200);
    const html = await sheet.text();
    expect(html).toContain("Nothing to pay here");
    expect(links(html)).toEqual([`callotto://checkout/done?status=done&state=${STATE}&to=%2Fapp%2Fstart`]);
  });

  it("switching back by hand: setup's confirm finds the shop's own open checkout, paid without the return link", async () => {
    const app = await start();
    const opened = await app.open("checkout", { plan: "solo" }, "safari");
    const sessionId = /cs_synthetic_\d+$/.exec(opened.headers.get("location") ?? "")![0];
    const activate = () => fetch(`${app.baseUrl}/api/app/onboarding/activate`, { method: "POST", headers: { cookie: app.cookie, "content-type": "application/json", "x-csrf-token": app.csrf }, body: "{}" });
    // Not paid yet: nothing confirmed, no error.
    const before = await activate();
    expect(before.status).toBe(200);
    expect((await before.json() as { paid: boolean }).paid).toBe(false);
    // Paid in Safari; the owner switches back without tapping "Open Call Otto" and no webhook has come.
    app.stripe.pay(sessionId, app.account.tenantId);
    const after = await activate();
    expect((await after.json() as { paid: boolean }).paid).toBe(true);
    expect((await app.store.getSubscription(app.account.tenantId))?.status).toBe("active");
  });

  it("the iPhone card step says where Pay goes; a browser's button is unchanged", () => {
    expect(payLabel("$24.50", true)).toBe("Pay $24.50 on callotto.co");
    expect(payLabel(null, true)).toBe("Add card on callotto.co");
    expect(payLabel("$24.50", false)).toBe("Pay $24.50");
  });
});

describe("phase 3: the billing session is billing-only", () => {
  const openBilling = async (app: Awaited<ReturnType<typeof start>>, next: "billing" | "chase" | "recordings" = "billing", via?: "safari") => {
    const cookie = (await app.open(next, {}, via)).headers.getSetCookie().find((value) => value.startsWith("afo_billing="))!.split(";")[0]!;
    const csrf = (await (await fetch(`${app.baseUrl}/api/app/sheet`, { headers: { cookie, "x-callotto-billing": "1" } })).json() as { csrf: string }).csrf;
    return { cookie, csrf };
  };

  it("gets 403 on calls, settings, team, export and delete-account, with or without the billing header", async () => {
    const app = await start();
    const { cookie, csrf } = await openBilling(app);
    for (const header of [{ "x-callotto-billing": "1" }, {}] as Array<Record<string, string>>) {
      const api = (method: string, path: string, body?: unknown) => fetch(`${app.baseUrl}${path}`, { method, redirect: "manual", headers: { cookie, ...header, ...(body ? { "content-type": "application/json", "x-csrf-token": csrf } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      expect((await api("GET", `/api/app/calls/${uuid()}`)).status).toBe(403);
      expect((await api("GET", "/api/app/settings")).status).toBe(403);
      expect((await api("PUT", "/api/app/settings", { businessName: "Taken" })).status).toBe(403);
      expect((await api("GET", "/api/app/team")).status).toBe(403);
      expect((await api("POST", "/api/app/team/invite", { email: "x@y.example" })).status).toBe(403);
      expect((await api("POST", "/api/app/handoff", { next: "billing" })).status).toBe(403);
      expect((await api("POST", "/api/app/onboarding/activate", {})).status).toBe(403);
      expect((await api("POST", "/api/app/billing/lead-refund", {})).status).toBe(403);
    }
    const page = (method: string, path: string, body?: URLSearchParams) => fetch(`${app.baseUrl}${path}`, { method, redirect: "manual", headers: { cookie, accept: "text/html", ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, ...(body ? { body } : {}) });
    expect((await page("GET", "/app/account/export")).status).toBe(403);
    expect((await page("POST", "/app/account/delete", new URLSearchParams({ csrf, confirm: "DELETE" }))).status).toBe(403);
    expect((await page("POST", "/app/account/sign-out-everywhere", new URLSearchParams({ csrf }))).status).toBe(403);
    expect(await app.store.getOwnerAccountByEmail(app.account.email)).not.toBeNull();
    // What it may read: its page's own data, which carries none of the shop's settings.
    const sheet = await fetch(`${app.baseUrl}/api/app/sheet`, { headers: { cookie, "x-callotto-billing": "1" } });
    expect(sheet.status).toBe(200);
    const data = await sheet.json() as Record<string, unknown>;
    expect(Object.keys(data).sort()).toEqual(["businessName", "csrf", "dashboard", "plan", "recordings", "shopId", "values", "version"]);
    expect(data.values).toEqual({});
  });

  it("an add-on's session reaches that add-on alone, not billing or the other add-on", async () => {
    const app = await start();
    const { cookie, csrf } = await openBilling(app, "recordings");
    const post = (path: string) => fetch(`${app.baseUrl}${path}`, { method: "POST", headers: { cookie, "x-callotto-billing": "1", "content-type": "application/json", "x-csrf-token": csrf }, body: "{}" });
    expect((await post("/api/app/billing/cancel")).status).toBe(403);
    expect((await post("/api/app/chase")).status).toBe(403);
    expect((await fetch(`${app.baseUrl}/api/app/billing/summary`, { headers: { cookie, "x-callotto-billing": "1" } })).status).toBe(403);
    expect((await post("/api/app/recordings")).status).not.toBe(403);
  });

  it("a normal session is untouched, and wins over a billing session on a normal page", async () => {
    const app = await start();
    const { cookie: billing } = await openBilling(app);
    expect((await fetch(`${app.baseUrl}/api/app/settings`, { headers: { cookie: app.cookie } })).status).toBe(200);
    const both = `${app.cookie}; ${billing}`;
    const normal = await (await fetch(`${app.baseUrl}/api/app/dashboard`, { headers: { cookie: both } })).json() as { sheet: unknown };
    expect(normal.sheet).toBeNull();
    expect((await fetch(`${app.baseUrl}/api/app/settings`, { headers: { cookie: both } })).status).toBe(200);
    expect((await fetch(`${app.baseUrl}/app/jobs`, { redirect: "manual", headers: { cookie: both, accept: "text/html" } })).headers.get("location") ?? "").not.toContain("/app/sheet");
    // The billing page itself, and its calls, use the billing session even with a sign-in present.
    const page = await (await fetch(`${app.baseUrl}/api/app/sheet`, { headers: { cookie: both, "x-callotto-billing": "1" } })).json() as { dashboard: { sheet: { page: string } | null } };
    expect(page.dashboard.sheet?.page).toBe("billing");
    expect((await fetch(`${app.baseUrl}/api/app/dashboard`, { headers: { cookie: both, "x-callotto-billing": "1" } })).status).toBe(403);
    expect((await fetch(`${app.baseUrl}/api/app/settings`, { headers: { cookie: both, "x-callotto-billing": "1" } })).status).toBe(403);
  });

  it("the old sheet claim can't be forged or reused: a correctly signed owner session carrying it is refused", async () => {
    const app = await start();
    const payload = Buffer.from(JSON.stringify({ accountId: app.account.id, tenantId: app.account.tenantId, sv: 0, csrf: "x".repeat(24), expiresAt: NOW.getTime() + 3_600_000, sheet: { page: "billing", state: STATE } })).toString("base64url");
    const signature = createHmac("sha256", app.env.SESSION_SIGNING_KEY!).update(`owner-session:${payload}`).digest("base64url");
    const old = `v1.${payload}.${signature}`;
    expect(verifyOwnerSession(old, app.env.SESSION_SIGNING_KEY!, NOW.getTime())).toBeNull();
    expect((await fetch(`${app.baseUrl}/api/app/dashboard`, { headers: { cookie: `afo_owner=${encodeURIComponent(old)}` } })).status).toBe(401);
    // Nor can an owner session pass as a billing one, or the reverse: different signatures.
    const minted = mintBillingSession(app.account, app.env.SESSION_SIGNING_KEY!, NOW.getTime(), { page: "billing", state: STATE, via: "safari" });
    expect(verifyOwnerSession(minted.value.replace(/^b1\./, "v1."), app.env.SESSION_SIGNING_KEY!, NOW.getTime())).toBeNull();
    expect(verifyBillingSession(mintOwnerSession(app.account, app.env.SESSION_SIGNING_KEY!, NOW.getTime()).replace(/^v1\./, "b1."), app.env.SESSION_SIGNING_KEY!, NOW.getTime())).toBeNull();
    // Thirty minutes, then nothing.
    expect(verifyBillingSession(minted.value, app.env.SESSION_SIGNING_KEY!, NOW.getTime() + BILLING_SESSION_TTL_SECONDS * 1_000 - 1)).not.toBeNull();
    expect(verifyBillingSession(minted.value, app.env.SESSION_SIGNING_KEY!, NOW.getTime() + BILLING_SESSION_TTL_SECONDS * 1_000)).toBeNull();
    // A billing session the server never recorded (minted elsewhere, or ended) is refused.
    expect((await fetch(`${app.baseUrl}/api/app/sheet`, { headers: { cookie: `afo_billing=${encodeURIComponent(minted.value)}`, "x-callotto-billing": "1" } })).status).toBe(401);
  });

  it("Done ends the billing session on the server and shows the 'Open Call Otto' page", async () => {
    const app = await start();
    const { cookie } = await openBilling(app, "billing", "safari");
    // The wrong state ends nothing.
    await fetch(`${app.baseUrl}/handoff/done?kind=billing&status=done&state=${"f".repeat(32)}&via=safari`, { headers: { cookie } });
    expect((await fetch(`${app.baseUrl}/api/app/sheet`, { headers: { cookie, "x-callotto-billing": "1" } })).status).toBe(200);
    const done = await fetch(`${app.baseUrl}/handoff/done?kind=billing&status=done&state=${STATE}&via=safari`, { redirect: "manual", headers: { cookie } });
    expect(done.status).toBe(200);
    expect(done.headers.getSetCookie().some((value) => value.startsWith("afo_billing=;") && value.includes("Max-Age=0"))).toBe(true);
    const html = await done.text();
    expect(html).toContain(`href="callotto://billing/done?status=done&amp;state=${STATE}"`);
    // Ended on the server: the same cookie, kept anyway, is refused.
    expect((await fetch(`${app.baseUrl}/api/app/sheet`, { headers: { cookie, "x-callotto-billing": "1" } })).status).toBe(401);
    // Build 2's sheet: Done still redirects back to the app.
    const sheet = await openBilling(app, "billing");
    const redirected = await fetch(`${app.baseUrl}/handoff/done?kind=billing&status=done&state=${STATE}`, { redirect: "manual", headers: { cookie: sheet.cookie } });
    expect(redirected.headers.get("location")).toBe(`callotto://billing/done?status=done&state=${STATE}`);
  });
});

describe("phase 3, Codex round 1: a billing session never sees owner data, and never signs a browser out", () => {
  const CALLER_NAME = "Zebediah Quillfeather";
  const TRANSCRIPT = "Caller: my unicorn-grade boiler hisses at midnight.";
  const CALLER_PHONE = "+15555550199";

  it("walks every route a billing session may use: none answers with calls, callers, transcripts, tasks, greeting, hours, forwarding or setup links", async () => {
    const app = await start({ chase: true });
    // A call with a caller and a transcript no billing page should ever carry.
    const service = new CallService(app.store, new InMemoryCalendar(), { now: () => NOW }, "https://callotto.example");
    await service.finalize({
      webhookEventId: "end:leak-probe", tenantId: app.account.tenantId, providerCallId: "leak-probe", fromNumber: CALLER_PHONE, startedAt: NOW.toISOString(), endedAt: NOW.toISOString(),
      durationSeconds: 120, transcript: TRANSCRIPT, recordingUrl: null, consentState: "disclosed",
      fields: { callerName: CALLER_NAME, companyName: null, callbackNumber: CALLER_PHONE, address: "77 Moonbeam Lane, Springfield IL 62701", serviceCategory: "HVAC repair", serviceCategoryConfidence: 1, problemDescription: "Boiler hisses", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9 },
    });
    // The owner's own dashboard does carry it (so the probe is real).
    expect(await (await fetch(`${app.baseUrl}/api/app/dashboard`, { headers: { cookie: app.cookie } })).text()).toContain(CALLER_NAME);
    const forbidden = [CALLER_NAME, "Zebediah", "unicorn-grade", "Moonbeam", "5555550199", "(555) 555-0123", "5555550123", "transcript", "\"calls\"", "\"tasks\"", "\"greeting\"", "\"hours\"", "forwarding", "\"line\"", "book-setup", "\"followups\""];
    const check = (route: string, body: string) => { for (const word of forbidden) expect(body, `${route} carried ${word}`).not.toContain(word); };
    for (const next of ["billing", "recordings", "chase"] as const) {
      const cookie = (await app.open(next, {}, "safari")).headers.getSetCookie().find((value) => value.startsWith("afo_billing="))!.split(";")[0]!;
      const headers = { cookie, "x-callotto-billing": "1" };
      const sheet = await fetch(`${app.baseUrl}/api/app/sheet`, { headers });
      const sheetBody = await sheet.text();
      expect(sheet.status).toBe(200);
      check(`${next} GET /api/app/sheet`, sheetBody);
      const csrf = (JSON.parse(sheetBody) as { csrf: string }).csrf;
      const post = (path: string, body: unknown) => fetch(`${app.baseUrl}${path}`, { method: "POST", headers: { ...headers, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify(body) });
      const routes: Array<[string, () => Promise<Response>]> = next === "billing" ? [
        ["GET /api/app/billing/summary", () => fetch(`${app.baseUrl}/api/app/billing/summary`, { headers })],
        ["GET /api/app/billing/details", () => fetch(`${app.baseUrl}/api/app/billing/details`, { headers })],
        ["POST /api/app/billing/preview", () => post("/api/app/billing/preview", { plan: "solo" })],
        ["POST /api/app/billing/card", () => post("/api/app/billing/card", { hosted: true })],
        ["POST /api/app/billing/card/complete", () => post("/api/app/billing/card/complete", { sessionId: "cs_synthetic_card" })],
        ["POST /api/app/billing/card/sync", () => post("/api/app/billing/card/sync", {})],
        ["POST /api/app/billing/cancel", () => post("/api/app/billing/cancel", {})],
        ["POST /api/app/billing/keep", () => post("/api/app/billing/keep", {})],
        ["POST /api/app/billing/change", () => post("/api/app/billing/change", { plan: "solo" })],
        ["POST /api/app/billing/plan", () => post("/api/app/billing/plan", { plan: "solo" })],
        ["POST /api/app/billing/unlimited", () => post("/api/app/billing/unlimited", { on: false })],
      ] : next === "recordings" ? [["POST /api/app/recordings", () => post("/api/app/recordings", { on: false })]] : [["POST /api/app/chase", () => post("/api/app/chase", { on: false })]];
      for (const [route, call] of routes) {
        const answer = await call();
        // Every route is really reached (a 404 would prove nothing): it answers, with an error or with data.
        expect(answer.status, `${next} ${route}`).not.toBe(404);
        check(`${next} ${route}`, await answer.text());
      }
      // The plan change answers with the billing page's own model: whose it is and the plan, nothing else.
      if (next === "billing") {
        for (const path of ["/api/app/billing/change", "/api/app/billing/plan"]) {
          const changed = await post(path, { plan: "solo" });
          expect(changed.status, path).toBe(200);
          expect(Object.keys(await changed.json() as object).sort()).toEqual(["billing", "checkoutConfigured", "csrf", "guarantee", "paid", "sheet", "shop", "usage", "viewer"]);
        }
      }
      // And the dashboard itself is refused outright.
      expect((await fetch(`${app.baseUrl}/api/app/dashboard`, { headers })).status).toBe(403);
      expect((await fetch(`${app.baseUrl}/api/app/dashboard`, { headers: { cookie } })).status).toBe(403);
    }
  });

  it("a stale billing form (expired or ended billing cookie, ?as=billing) clears only the billing cookie; the owner stays signed in", async () => {
    const app = await start();
    const expired = mintBillingSession(app.account, app.env.SESSION_SIGNING_KEY!, NOW.getTime() - 31 * 60_000, { page: "billing", state: STATE, via: "safari" }).value;
    for (const billingCookie of [`afo_billing=${encodeURIComponent(expired)}`, ""]) {
      const posted = await fetch(`${app.baseUrl}/app/billing/checkout?as=billing`, { method: "POST", redirect: "manual", headers: { cookie: [app.cookie, billingCookie].filter(Boolean).join("; "), "content-type": "application/x-www-form-urlencoded", accept: "text/html" }, body: new URLSearchParams({ csrf: app.csrf, plan: "solo" }) });
      expect(posted.status).toBe(410);
      expect(await posted.text()).toContain("This link has expired");
      const cookies = posted.headers.getSetCookie();
      expect(cookies.some((value) => value.startsWith("afo_owner="))).toBe(false);
      if (billingCookie) expect(cookies.some((value) => value.startsWith("afo_billing=;"))).toBe(true);
      // The normal sign-in still works.
      expect((await fetch(`${app.baseUrl}/api/app/dashboard`, { headers: { cookie: app.cookie } })).status).toBe(200);
    }
    // The billing page itself, with its session ended: the same page, never a sign-out.
    const page = await fetch(`${app.baseUrl}/app/sheet/billing`, { redirect: "manual", headers: { cookie: `afo_billing=${encodeURIComponent(expired)}`, accept: "text/html" } });
    expect(page.status).toBe(410);
    expect(page.headers.getSetCookie().some((value) => value.startsWith("afo_owner="))).toBe(false);
    expect(app.stripe.calls.filter((call) => call.path === "checkout/sessions")).toEqual([]);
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

  it("in the phone app, a deleted account lands on the app's own sign-in saying so once; a browser goes to the website (walk 12-03)", async () => {
    const appAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 CallOttoApp/1.0";
    const inApp = await start();
    const deleted = await fetch(`${inApp.baseUrl}/app/account/delete`, { method: "POST", redirect: "manual", headers: { cookie: inApp.cookie, "content-type": "application/x-www-form-urlencoded", "user-agent": appAgent }, body: new URLSearchParams({ csrf: inApp.csrf, confirm: "DELETE", password: "synthetic-pass-1" }) });
    expect(deleted.status).toBe(303);
    expect(deleted.headers.get("location")).toBe("/login");
    const cookies = deleted.headers.getSetCookie();
    expect(cookies.some((value) => value.startsWith("afo_owner=;"))).toBe(true);
    const notice = cookies.find((value) => value.startsWith("afo_deleted="))!;
    expect(notice).toContain("Path=/login");
    const signIn = await fetch(`${inApp.baseUrl}/login`, { headers: { cookie: notice.split(";")[0]!, "user-agent": appAgent } });
    const html = await signIn.text();
    expect(html).toContain('<p class="authnotice" role="status">Your account was deleted.</p>');
    // Once: the sign-in clears it.
    expect(signIn.headers.getSetCookie().some((value) => value.startsWith("afo_deleted=;") && value.includes("Max-Age=0"))).toBe(true);
    // Never from an address someone could send.
    expect(await (await fetch(`${inApp.baseUrl}/login?deleted=1`)).text()).not.toContain("Your account was deleted.");
    expect(await (await fetch(`${inApp.baseUrl}/login`)).text()).not.toContain("authnotice\"");
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    // A browser: the website's goodbye, as before.
    const browser = await start();
    const gone = await remove(browser);
    expect(gone.headers.get("location")).toBe("/?deleted=1");
    expect(gone.headers.getSetCookie().some((value) => value.startsWith("afo_deleted="))).toBe(false);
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
