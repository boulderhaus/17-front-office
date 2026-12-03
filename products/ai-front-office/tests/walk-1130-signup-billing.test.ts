import { mkdtemp, writeFile } from "node:fs/promises";
import { withCatalogPrices } from "./support/stripe-prices.js";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { parseEmailBody } from "../src/adapters/resend.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";
import { startSignup } from "./signup-steps.js";

/**
 * Walk 11-30 (founder): no account and no card step without a mobile; an owner who hasn't paid lands on the card step,
 * never the dashboard; a teammate invite goes by email as well as by link, and the owner sees who is still invited.
 * Stripe and email are stubs: nothing leaves the process.
 */
const STRIPE_ENV = { STRIPE_SECRET_KEY: "sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_WEBHOOK_SECRET: "whsec_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_PRICE_ID_SOLO: "price_solo_synthetic" };
const EMAIL_ENV = { RESEND_API_KEY: "re_synthetic", RESEND_FROM_EMAIL: "alerts@example.test" };

let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

async function start(extra: Record<string, string> = {}, options: { web?: boolean } = {}) {
  const store = new InMemoryStore();
  await store.saveConfig(createDemoConfig());
  const stripeCalls: string[] = [];
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    stripeCalls.push(`${init?.method ?? "GET"} ${url.replace("https://api.stripe.com/v1/", "")}`);
    if (url.endsWith("/checkout/sessions") && init?.method === "POST") return new Response(JSON.stringify({ id: "cs_synthetic", url: "https://checkout.stripe.com/c/pay/cs_synthetic" }));
    throw new Error(`Unexpected request in test: ${url}`);
  }) as typeof fetch;
  let webDir: string | undefined;
  if (options.web) {
    webDir = await mkdtemp(join(tmpdir(), "otto-web-"));
    await writeFile(join(webDir, "index.html"), "<!doctype html><title>Call Otto</title><div id=root></div>");
  }
  const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "https://callotto.example", ...extra });
  server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: { now: () => new Date("2026-12-01T14:00:00.000Z") }, integrations: {}, logger: () => undefined, fetcher: withCatalogPrices(fetcher), ...(webDir ? { ownerWeb: { dir: webDir } } : {}) }));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  return { baseUrl: `http://127.0.0.1:${address.port}`, store, stripeCalls };
}

const form = (baseUrl: string, path: string, fields: Record<string, string>, cookie = "") => fetch(`${baseUrl}${path}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(fields) });
const sessionOf = (response: Response): string => response.headers.getSetCookie().find((value) => value.startsWith("afo_owner="))!.split(";")[0]!;

describe("walk 11-30: the mobile is required before an account or a card step", () => {
  it("Google, Microsoft and email-link sign-ups land on the same shop screen: no mobile, no account, no Stripe call", async () => {
    const app = await start(STRIPE_ENV);
    // A password sign-up's pending identity stands in for every provider: all of them finish on POST /signup.
    const { cookie, email } = await startSignup(app.baseUrl);
    const refused = await form(app.baseUrl, "/signup", { businessName: "Synthetic Air", phone: "", plan: "solo" }, cookie);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('id="signup-phone-error"');
    expect(await app.store.getOwnerAccountByEmail(email)).toBeNull();
    expect(app.stripeCalls).toEqual([]);
    // With the mobile: the account, then straight to Stripe's card page.
    const made = await form(app.baseUrl, "/signup", { businessName: "Synthetic Air", phone: "(555) 555-0123", plan: "solo" }, cookie);
    expect(made.status).toBe(303);
    expect(made.headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_synthetic");
    expect(app.stripeCalls).toEqual(["POST checkout/sessions"]);
  });

  it("an account with no mobile on file (made before it was required) can't start checkout: it's sent to add one", async () => {
    const app = await start(STRIPE_ENV);
    const { cookie } = await startSignup(app.baseUrl);
    const session = sessionOf(await form(app.baseUrl, "/signup", { businessName: "Synthetic Air", phone: "5555550123" }, cookie));
    const account = [...(await app.store.listOwnerAccounts(50))].find((item) => item.status === "pending_activation")!;
    await app.store.deleteIntegrationSecret(account.tenantId, "notifications", "owner-primary");
    // The open session from sign-up would be reused; a stale one is not, so the guard is what decides.
    await app.store.deleteIntegrationSecret(account.tenantId, "stripe", "open_checkout");
    app.stripeCalls.length = 0;
    const { csrf } = await (await fetch(`${app.baseUrl}/api/app/dashboard`, { headers: { cookie: session } })).json() as { csrf: string };
    const checkout = await form(app.baseUrl, "/app/billing/checkout", { csrf, from: "start", plan: "solo" }, session);
    expect(checkout.status).toBe(303);
    expect(checkout.headers.get("location")).toBe("/app/settings/alerts?mobile=required");
    expect(app.stripeCalls).toEqual([]);
  });
});

describe("walk 11-30: an owner who hasn't paid goes to the card step, never the dashboard", () => {
  it("every dashboard page sends an unpaid owner to /app/start; the card step and Settings stay open", async () => {
    const app = await start(STRIPE_ENV, { web: true });
    const { cookie } = await startSignup(app.baseUrl);
    const session = sessionOf(await form(app.baseUrl, "/signup", { businessName: "Synthetic Air", phone: "5555550123" }, cookie));
    const get = (path: string) => fetch(`${app.baseUrl}${path}`, { redirect: "manual", headers: { cookie: session } });
    for (const path of ["/app", "/app/jobs", "/app/calendar", "/app/team", "/app/calls"]) {
      const response = await get(path);
      expect([path, response.status, response.headers.get("location")]).toEqual([path, 303, "/app/start"]);
    }
    for (const path of ["/app/start", "/app/settings", "/app/settings/alerts"]) expect([path, (await get(path)).status]).toEqual([path, 200]);
    // Paid: the dashboard opens.
    const account = [...(await app.store.listOwnerAccounts(50))][0]!;
    const stamp = "2026-12-01T14:00:00.000Z";
    await app.store.saveSubscription({ tenantId: account.tenantId, providerCustomerId: "cus_synthetic", providerSubscriptionId: "sub_synthetic", status: "active", currentPeriodEnd: null, providerEventCreatedAt: stamp, createdAt: stamp, updatedAt: stamp });
    expect((await get("/app")).status).toBe(200);
  });

  it("without Stripe (demo, local) nothing is held back", async () => {
    const app = await start({}, { web: true });
    const { cookie } = await startSignup(app.baseUrl);
    const session = sessionOf(await form(app.baseUrl, "/signup", { businessName: "Synthetic Air", phone: "5555550123" }, cookie));
    expect((await fetch(`${app.baseUrl}/app`, { redirect: "manual", headers: { cookie: session } })).status).toBe(200);
  });
});

describe("walk 11-30: inviting a teammate sends an email and keeps the link", () => {
  async function owner(extra: Record<string, string>) {
    const app = await start(extra);
    const { cookie } = await startSignup(app.baseUrl);
    const session = sessionOf(await form(app.baseUrl, "/signup", { businessName: "Gulf Air & Heat", phone: "5555550123" }, cookie));
    const account = [...(await app.store.listOwnerAccounts(50))][0]!;
    await app.store.markOwnerEmailVerified(account.id, "2026-12-01T14:00:00.000Z", null);
    const { csrf } = await (await fetch(`${app.baseUrl}/api/app/team`, { headers: { cookie: session } })).json() as { csrf: string };
    const invite = (email: string) => fetch(`${app.baseUrl}/api/app/team/invite`, { method: "POST", headers: { cookie: session, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ email }) });
    const team = async () => (await (await fetch(`${app.baseUrl}/api/app/team`, { headers: { cookie: session } })).json()) as { invites: Array<{ email: string; expiresAt: string; emailedAt: string | null }> };
    return { app, account, invite, team };
  }

  it("emails the invite (shop name and accept link, plain and short), returns the link to copy, and lists it as waiting", async () => {
    const { app, account, invite, team } = await owner(EMAIL_ENV);
    const response = await invite("Crew@Example.test");
    expect(response.status).toBe(200);
    const body = await response.json() as { inviteUrl: string; email: string; emailed: boolean };
    expect(body).toMatchObject({ email: "crew@example.test", emailed: true });
    expect(body.inviteUrl).toMatch(/^https:\/\/callotto\.example\/join\?shop=shop_[a-f0-9-]+&token=[A-Za-z0-9_-]{43}$/);
    const sent = [...app.store.notifications.values()].filter((item) => item.channel === "email" && item.destinationRef === "email:crew@example.test");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.tenantId).toBe(account.tenantId);
    const email = parseEmailBody(sent[0]!.body);
    expect(email.subject).toBe("Join Gulf Air & Heat on Call Otto");
    expect(email.text).toContain(body.inviteUrl);
    expect(email.text).toContain("Gulf Air & Heat");
    expect(email.text).not.toContain("—");
    expect(email.text.split(/\s+/).length).toBeLessThan(60);
    expect((await team()).invites).toEqual([{ email: "crew@example.test", expiresAt: "2026-12-03T14:00:00.000Z", emailedAt: "2026-12-01T14:00:00.000Z" }]);
    // A second invite for the same person replaces the row; a different person adds one.
    await invite("crew@example.test");
    await invite("helper@example.test");
    expect((await team()).invites.map((item) => item.email).sort()).toEqual(["crew@example.test", "helper@example.test"]);
    // Joining takes them off the waiting list.
    const url = new URL(((await (await invite("joiner@example.test")).json()) as { inviteUrl: string }).inviteUrl);
    const joined = await form(app.baseUrl, "/join", { shop: url.searchParams.get("shop")!, token: url.searchParams.get("token")!, name: "Synthetic Joiner", password: "long-password-for-tests", consent: "yes" });
    expect(joined.status).toBe(303);
    expect((await team()).invites.map((item) => item.email)).not.toContain("joiner@example.test");
  });

  it("with email off: no email, the link to copy, and the row says link only", async () => {
    const { app, invite, team } = await owner({});
    const body = await (await invite("crew@example.test")).json() as { inviteUrl: string; emailed: boolean };
    expect(body.emailed).toBe(false);
    expect(body.inviteUrl).toContain("/join?shop=");
    expect([...app.store.notifications.values()].filter((item) => item.channel === "email" && item.destinationRef === "email:crew@example.test")).toHaveLength(0);
    expect((await team()).invites).toEqual([{ email: "crew@example.test", expiresAt: "2026-12-03T14:00:00.000Z", emailedAt: null }]);
  });
});
