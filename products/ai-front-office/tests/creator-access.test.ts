import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { parseEmailBody } from "../src/adapters/resend.js";
import { SMS_CONSENT_VERSION } from "../src/admin/footer.js";
import { UsageAlertService } from "../src/application/usage-alerts.js";
import { demoEnvironment } from "../src/config/environment.js";
import { creatorEndsAt, creatorGrantState, defaultCreatorEndDate, normalizeCreatorEmail, parseCreatorEmails } from "../src/domain/creator-access.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { SubscriptionRecord } from "../src/domain/models.js";
import { createRequestHandler, type FrontOfficeHandler } from "../src/http/app.js";
import { startSignup } from "./signup-steps.js";
import { withCatalogPrices } from "./support/stripe-prices.js";

/**
 * Free creator access (CREATOR_ACCESS_ENABLED): emails added on /admin/owners get a plan with no card until an end
 * date, claimed by the shop whose owner proves the email. Stripe and email are stubs: nothing leaves the process.
 * Synthetic emails and 555 numbers only.
 */
const WEBHOOK_SECRET = "whsec_synthetic_abcdefghijklmnopqrstuvwxyz";
const STRIPE_ENV = { STRIPE_SECRET_KEY: "sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, STRIPE_PRICE_ID_SOLO: "price_solo_synthetic", STRIPE_PRICE_ID_TEAM: "price_team_synthetic", STRIPE_PRICE_ID_FLEET: "price_fleet_synthetic" };
const EMAIL_ENV = { RESEND_API_KEY: "re_synthetic", RESEND_FROM_EMAIL: "alerts@example.test" };
const ON = { ...STRIPE_ENV, ...EMAIL_ENV, CREATOR_ACCESS_ENABLED: "true" };
const OFF = { ...STRIPE_ENV, ...EMAIL_ENV };
const ADMIN = "admin-token-abcdefghijklmnopqrstuvwxyz";
const START = Date.parse("2026-12-02T15:00:00.000Z");

let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

async function start(extra: Record<string, string>) {
  const store = new InMemoryStore();
  await store.saveConfig(createDemoConfig());
  let nowMs = START;
  const stripeCalls: string[] = [];
  const subscriptions = new Map<string, Record<string, unknown>>();
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const call = `${init?.method ?? "GET"} ${url.replace("https://api.stripe.com/v1/", "")}`;
    stripeCalls.push(call);
    if (url.endsWith("/checkout/sessions") && init?.method === "POST") return new Response(JSON.stringify({ id: "cs_synthetic", url: "https://checkout.stripe.com/c/pay/cs_synthetic" }));
    const sub = /\/subscriptions\/([^/?]+)$/.exec(url);
    if (sub && subscriptions.has(decodeURIComponent(sub[1]!))) return Response.json(subscriptions.get(decodeURIComponent(sub[1]!)));
    throw new Error("Unexpected request in test");
  }) as typeof fetch;
  const logs: Array<Record<string, unknown>> = [];
  const env = demoEnvironment({ ADMIN_TOKEN: ADMIN, TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", PUBLIC_BASE_URL: "https://callotto.example", ...extra });
  const handler: FrontOfficeHandler = createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: { now: () => new Date(nowMs) }, integrations: {}, logger: (entry) => { logs.push(entry); }, fetcher: withCatalogPrices(fetcher) });
  server = createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const form = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) => fetch(`${baseUrl}${path}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields) });
  const admin = { authorization: `Bearer ${ADMIN}` };
  return {
    baseUrl, store, stripeCalls, logs, handler, subscriptions, form,
    setNow: (iso: string) => { nowMs = Date.parse(iso); },
    /** The founder admin's Add, with the admin token (same route the page's form posts). */
    grant: (emails: string, fields: Record<string, string> = {}) => form("/admin/creators", { emails, plan: "solo", ends: "2027-01-27", ...fields }, admin),
    adminPage: async () => (await fetch(`${baseUrl}/admin/owners`, { headers: admin })).text(),
    remove: (id: string) => form(`/admin/creators/${id}/remove`, {}, admin),
    webhook: (event: unknown) => {
      const body = JSON.stringify(event);
      const timestamp = Math.floor(nowMs / 1_000);
      const signature = createHmac("sha256", WEBHOOK_SECRET).update(`${timestamp}.${body}`).digest("hex");
      return fetch(`${baseUrl}/webhooks/stripe`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": `t=${timestamp},v1=${signature}` }, body });
    },
  };
}
type App = Awaited<ReturnType<typeof start>>;

const cookieOf = (response: Response, name: string): string | null => response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`))?.split(";")[0] ?? null;

/** "Email me a sign-in link", opened and tapped in this browser: Google and Microsoft land the same way (a proven email). */
async function provenEmail(app: App, email: string): Promise<Response> {
  await fetch(`${app.baseUrl}/login/email`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email }) });
  const sent = [...app.store.notifications.values()].filter((item) => item.idempotencyKey.startsWith("sign-in-link:") && item.destinationRef === `email:${email}`).at(-1)!;
  const token = /\/login\/link\?token=([A-Za-z0-9_-]+)/.exec(sent.body)![1]!;
  const bind = cookieOf(await fetch(`${app.baseUrl}/login/link?token=${token}`), "afo_sign_in_link");
  return app.form("/login/link", { token }, bind ? { cookie: bind } : {});
}

/** Sign up with a proven email: the link, then the shop screen. Returns the shop screen's answer. */
async function provenSignup(app: App, email: string, plan = "solo"): Promise<Response> {
  const pending = cookieOf(await provenEmail(app, email), "afo_pending_identity")!;
  return app.form("/signup", { businessName: "Synthetic Air", phone: "(555) 555-0123", plan }, { cookie: pending });
}

async function dashboard(app: App, session: string) {
  return await (await fetch(`${app.baseUrl}/api/app/dashboard`, { headers: { cookie: session } })).json() as { csrf: string; paid: boolean; needsCard: boolean; billing: { status: string; creatorUntil: string | null }; usage: { extraCalls: number; extraCents: number } };
}

const owner = async (app: App, email: string) => (await app.store.getOwnerAccountByEmail(email))!;

describe("free creator access: the grant", () => {
  it("emails parse from a paste (one per line, commas, any case), deduplicated; anything else is counted, never echoed", () => {
    expect(parseCreatorEmails(" Maya@Creator.example\nleo@creator.example, maya@creator.example;not-an-email  sam@creator.example ")).toEqual({ emails: ["maya@creator.example", "leo@creator.example", "sam@creator.example"], invalid: 1 });
    expect(normalizeCreatorEmail("  Maya@Creator.Example ")).toBe("maya@creator.example");
  });

  it("ends at the midnight after the chosen day in New York (winter and summer), never today or before; the default is 8 weeks out", () => {
    const now = new Date(START);
    expect(creatorEndsAt("2027-01-27", now)).toBe("2027-01-28T05:00:00.000Z");
    expect(creatorEndsAt("2027-07-04", now)).toBe("2027-07-05T04:00:00.000Z");
    expect(creatorEndsAt("2026-12-01", now)).toBeNull();
    expect(creatorEndsAt("Jan 27", now)).toBeNull();
    expect(defaultCreatorEndDate(now)).toBe("2027-01-27");
  });
});

describe("free creator access: sign-up and sign-in (CREATOR_ACCESS_ENABLED)", () => {
  it("a granted email proven at sign-up skips Checkout: no Stripe call, no customer, the grant's plan, setup next", async () => {
    const app = await start(ON);
    expect((await app.grant("Maya@Creator.example", { plan: "team" })).status).toBe(303);
    const made = await provenSignup(app, "maya@creator.example", "solo");
    expect(made.status).toBe(303);
    expect(made.headers.get("location")).toBe("/app/start");
    expect(app.stripeCalls).toEqual([]);
    const account = await owner(app, "maya@creator.example");
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator", providerCustomerId: null, providerSubscriptionId: null, currentPeriodEnd: "2027-01-28T05:00:00.000Z" });
    // The grant's plan, not the one picked at sign-up: Team's calls and limits.
    expect(await app.store.getConfig(account.tenantId)).toMatchObject({ planId: "team", includedCalls: 250, unlimitedCalls: false });
    const model = await dashboard(app, cookieOf(made, "afo_owner")!);
    expect(model).toMatchObject({ paid: true, needsCard: false, billing: { status: "creator", creatorUntil: "2027-01-28T05:00:00.000Z" } });
    // The admin list says which shop has it; the email is never in a log line.
    expect(await app.adminPage()).toContain(`active on <strong>Synthetic Air</strong> <code>${account.tenantId}</code>`);
    expect(JSON.stringify(app.logs)).not.toContain("creator.example");
    expect(app.logs.some((entry) => entry.event === "creator_access_claimed" && entry.via === "signup")).toBe(true);
  });

  it("an existing unpaid account claims its grant when it next signs in with a proven email (the open card page is dropped)", async () => {
    const app = await start(ON);
    // A password sign-up before the grant existed: straight to Stripe's card page, and never paid.
    const { cookie } = await startSignup(app.baseUrl, { email: "leo@creator.example" });
    const first = await app.form("/signup", { businessName: "Leo Plumbing", phone: "5555550124" }, { cookie });
    expect(first.headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_synthetic");
    const account = await owner(app, "leo@creator.example");
    expect(await app.store.getIntegrationSecret(account.tenantId, "stripe", "open_checkout")).not.toBeNull();
    // Added now: the account's email isn't proven (a password proves nothing), so it waits.
    await app.grant("leo@creator.example");
    expect((await app.store.getCreatorGrantByEmail("leo@creator.example"))!.claimedTenantId).toBeNull();
    app.stripeCalls.length = 0;
    // The email link proves it and signs them in: the grant is theirs, no Stripe call.
    const signedIn = await provenEmail(app, "leo@creator.example");
    expect(signedIn.status).toBe(303);
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator", providerCustomerId: null });
    expect(await app.store.getIntegrationSecret(account.tenantId, "stripe", "open_checkout")).toBeNull();
    expect(app.stripeCalls).toEqual([]);
    const model = await dashboard(app, cookieOf(signedIn, "afo_owner")!);
    expect(model).toMatchObject({ paid: true, needsCard: false });
  });

  it("an account that already proved its email gets the grant the moment it's added", async () => {
    const app = await start(ON);
    const made = await provenSignup(app, "sam@creator.example");
    expect(made.headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_synthetic");
    await app.grant("sam@creator.example");
    expect(await app.store.getSubscription((await owner(app, "sam@creator.example")).tenantId)).toMatchObject({ status: "creator" });
  });

  it("an unproven email (password sign-up) never claims: no card page either, a confirmation email, and the confirmed link claims it", async () => {
    const app = await start(ON);
    await app.grant("ana@creator.example");
    const { cookie } = await startSignup(app.baseUrl, { email: "ana@creator.example", password: "synthetic-pass-1" });
    const made = await app.form("/signup", { businessName: "Ana Electric", phone: "5555550125" }, { cookie });
    expect(made.status).toBe(200);
    const page = await made.text();
    expect(page).toContain("Your free creator access starts when you confirm your email.");
    expect(page).not.toContain("—");
    expect(app.stripeCalls).toEqual([]);
    const account = await owner(app, "ana@creator.example");
    expect(await app.store.getSubscription(account.tenantId)).toBeNull();
    expect((await app.store.getCreatorGrantByEmail("ana@creator.example"))!.claimedTenantId).toBeNull();
    // Signing in with the password proves nothing either: still not claimed.
    const login = await app.form("/login", { email: "ana@creator.example", password: "synthetic-pass-1" });
    expect(login.status).toBe(303);
    expect((await app.store.getCreatorGrantByEmail("ana@creator.example"))!.claimedTenantId).toBeNull();
    // The confirmation email, opened signed in: proven, claimed, on to setup. The password still works.
    const confirm = [...app.store.notifications.values()].find((item) => item.idempotencyKey.startsWith("email-confirm:"))!;
    expect(parseEmailBody(confirm.body).subject).toBe("Confirm your Call Otto email");
    const link = /(\/app\/confirm-email\?token=[A-Za-z0-9_%-]+)/.exec(confirm.body)![1]!;
    const confirmed = await fetch(`${app.baseUrl}${link}`, { redirect: "manual", headers: { cookie: cookieOf(made, "afo_owner")! } });
    expect(confirmed.headers.get("location")).toBe("/app/start");
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator" });
    expect((await app.form("/login", { email: "ana@creator.example", password: "synthetic-pass-1" })).status).toBe(303);
  });

  it("an email with no grant still gets the normal card wall; so does a grant that ended or was removed", async () => {
    const app = await start(ON);
    expect((await provenSignup(app, "nobody@shop.example")).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_synthetic");
    await app.grant("late@creator.example");
    await app.grant("gone@creator.example");
    const gone = (await app.store.getCreatorGrantByEmail("gone@creator.example"))!;
    await app.remove(gone.id);
    app.setNow("2027-01-28T05:00:00.000Z");
    expect((await provenSignup(app, "late@creator.example")).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_synthetic");
    expect((await provenSignup(app, "gone@creator.example")).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_synthetic");
    for (const email of ["nobody@shop.example", "late@creator.example", "gone@creator.example"]) {
      expect((await app.store.getSubscription((await owner(app, email)).tenantId))?.status ?? null, email).not.toBe("creator");
    }
  });

  it("one grant, one shop: a claimed grant can't be claimed by another shop", async () => {
    const store = new InMemoryStore();
    await store.upsertCreatorGrant({ id: "00000000-0000-4000-8000-000000000001", email: "one@creator.example", plan: "solo", endsAt: "2027-01-28T05:00:00.000Z", note: "", at: "2026-12-02T15:00:00.000Z" });
    expect(await store.claimCreatorGrant("one@creator.example", "shop_a", "2026-12-02T16:00:00.000Z")).toMatchObject({ claimedTenantId: "shop_a" });
    expect(await store.claimCreatorGrant("one@creator.example", "shop_b", "2026-12-02T16:00:00.000Z")).toBeNull();
    expect(await store.claimCreatorGrant("one@creator.example", "shop_a", "2026-12-03T16:00:00.000Z")).toMatchObject({ claimedTenantId: "shop_a", claimedAt: "2026-12-02T16:00:00.000Z" });
  });
});

describe("free creator access: ending it", () => {
  async function liveCreator(app: App, email: string) {
    await app.grant(email);
    const made = await provenSignup(app, email);
    const account = await owner(app, email);
    // As if the line went live: the shop is active and answering.
    await app.store.updateOwnerAccountStatus(account.id, "active", new Date(START).toISOString());
    await app.store.saveConfig({ ...await app.store.getConfig(account.tenantId), paused: false, ownerNotificationRefs: ["owner-primary"] });
    return { account, session: cookieOf(made, "afo_owner")! };
  }

  it("at the end date the hourly pass puts a live shop on the normal paywall: paused for billing, the lapse text, a card to start a plan", async () => {
    const app = await start(ON);
    const { account } = await liveCreator(app, "maya@creator.example");
    expect(await app.handler.runCreatorAccess()).toEqual({ ended: 0, failed: 0 });
    app.setNow("2027-01-28T05:00:00.000Z");
    expect(await app.handler.runCreatorAccess()).toEqual({ ended: 1, failed: 0 });
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "canceled", providerCustomerId: null, providerSubscriptionId: null });
    expect(await app.store.getConfig(account.tenantId)).toMatchObject({ paused: true, pausedForBilling: true });
    const text = [...app.store.notifications.values()].find((item) => item.idempotencyKey.startsWith(`billing-lapse:${account.tenantId}:creator-end:`))!;
    expect(text.body).toContain("Your plan isn't active, so Otto is paused");
    // Eight weeks on, they sign in again (and nothing brings the grant back): the plan isn't active.
    const again = cookieOf(await provenEmail(app, "maya@creator.example"), "afo_owner")!;
    expect(await dashboard(app, again)).toMatchObject({ paid: false, billing: { status: "canceled", creatorUntil: null } });
    // Idempotent: the next pass changes nothing and sends nothing more.
    expect(await app.handler.runCreatorAccess()).toEqual({ ended: 0, failed: 0 });
    // Paying is the normal Checkout.
    const { csrf } = await dashboard(app, again);
    const checkout = await app.form("/app/billing/checkout", { csrf, plan: "solo" }, { cookie: again });
    expect(checkout.headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_synthetic");
    expect(await app.adminPage()).toMatch(/<td>ended<\/td>/);
  });

  it("Remove cuts it off at once (not at the next pass); a shop never switched on goes back to the card step", async () => {
    const app = await start(ON);
    await app.grant("leo@creator.example");
    const made = await provenSignup(app, "leo@creator.example");
    const account = await owner(app, "leo@creator.example");
    const grant = (await app.store.getCreatorGrantByEmail("leo@creator.example"))!;
    const removed = await app.remove(grant.id);
    expect(removed.headers.get("location")).toBe("/admin/owners?creators=removed#creator-access");
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "not_started" });
    expect(await dashboard(app, cookieOf(made, "afo_owner")!)).toMatchObject({ paid: false, needsCard: true });
    expect(creatorGrantState((await app.store.getCreatorGrant(grant.id))!, new Date(START))).toBe("removed");
    // Signing in again doesn't bring it back.
    await provenEmail(app, "leo@creator.example");
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "not_started" });
  });

  it("re-adding a removed creator puts their shop back on it (and turns a paused line back on)", async () => {
    const app = await start(ON);
    const { account } = await liveCreator(app, "maya@creator.example");
    await app.remove((await app.store.getCreatorGrantByEmail("maya@creator.example"))!.id);
    expect(await app.store.getConfig(account.tenantId)).toMatchObject({ paused: true, pausedForBilling: true });
    await app.grant("maya@creator.example", { ends: "2027-03-01" });
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator", currentPeriodEnd: "2027-03-02T05:00:00.000Z" });
    expect(await app.store.getConfig(account.tenantId)).toMatchObject({ paused: false, pausedForBilling: false });
  });

  it("Stripe never ends it: an old subscription's cancel for a creator shop is ignored", async () => {
    const app = await start(ON);
    await app.grant("maya@creator.example");
    await provenSignup(app, "maya@creator.example");
    const account = await owner(app, "maya@creator.example");
    app.subscriptions.set("sub_old", { id: "sub_old", status: "canceled", customer: "cus_old", metadata: { tenant_id: account.tenantId }, items: { data: [{ price: { id: "price_solo_synthetic", unit_amount: 4_900 } }] } });
    app.setNow("2026-12-02T16:00:00.000Z");
    const response = await app.webhook({ id: "evt_old_cancel", type: "customer.subscription.deleted", created: Math.floor(Date.parse("2026-12-02T16:00:00.000Z") / 1_000), data: { object: { id: "sub_old", status: "canceled", metadata: { tenant_id: account.tenantId } } } });
    expect(response.status).toBe(200);
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator" });
  });
});

describe("free creator access: the shop's plan", () => {
  it("never billed: no extra calls shown, no plan change, no billing page; Settings says until when", async () => {
    const app = await start(ON);
    await app.grant("maya@creator.example");
    const made = await provenSignup(app, "maya@creator.example");
    const session = cookieOf(made, "afo_owner")!;
    const { csrf } = await dashboard(app, session);
    const change = await fetch(`${app.baseUrl}/api/app/billing/change`, { method: "POST", headers: { cookie: session, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ plan: "fleet" }) });
    expect(change.status).toBe(409);
    expect((await change.json() as { error: string }).error).toBe("You’re on free creator access. Your plan stays as it is until it ends.");
    const portal = await app.form("/app/billing/portal", { csrf }, { cookie: session, accept: "text/html" });
    expect(portal.headers.get("location")).toBe("/app/settings/plan");
    expect(app.stripeCalls).toEqual([]);
  });

  it("past the plan's calls: Otto keeps answering, no extra-call alert is sent, and creator_access_over_included is logged", async () => {
    const store = new InMemoryStore();
    const config = { ...createDemoConfig("shop_creator"), includedCalls: 60, ownerNotificationRefs: ["owner-primary"] };
    await store.saveConfig(config);
    const stamp = "2026-12-02T15:00:00.000Z";
    const subscription: SubscriptionRecord = { tenantId: "shop_creator", providerCustomerId: null, providerSubscriptionId: null, status: "creator", currentPeriodEnd: "2027-01-28T05:00:00.000Z", providerEventCreatedAt: stamp, createdAt: stamp, updatedAt: stamp };
    await store.saveSubscription(subscription);
    store.getUsageSummary = async (_tenant, periodStart, periodEnd) => ({ periodStart, periodEnd, billableCalls: 61, excludedSpamCalls: 0, excludedShortCalls: 0, billedMinutes: 120 });
    const logs: Array<Record<string, unknown>> = [];
    const alerts = new UsageAlertService(store, { now: () => new Date(stamp) }, "https://callotto.example", false, (entry) => { logs.push(entry); });
    expect(await alerts.check("shop_creator")).toBe(0);
    expect(store.notifications.size).toBe(0);
    expect(logs).toEqual([{ level: "info", event: "creator_access_over_included", tenantId: "shop_creator", counted: 61, included: 60 }]);
    // A paying shop at the same count still gets its alert.
    await store.saveSubscription({ ...subscription, status: "active", providerEventCreatedAt: "2026-12-02T15:00:01.000Z" });
    expect(await alerts.check("shop_creator")).toBeGreaterThan(0);
  });
});

describe("free creator access: off (CREATOR_ACCESS_ENABLED unset) changes nothing", () => {
  /** Every step of a sign-up, as the browser sees it. */
  async function signupFlow(app: App, email: string) {
    const shopPage = await (await fetch(`${app.baseUrl}/signup`, { headers: { cookie: cookieOf(await provenEmail(app, email), "afo_pending_identity")! } })).text();
    const made = await provenSignup(app, email);
    const account = await owner(app, email);
    return {
      shopPage: shopPage.replace(/shop-step-\d+|value="[A-Za-z0-9_-]{20,}"/g, "x"),
      status: made.status,
      location: made.headers.get("location"),
      stripeCalls: [...app.stripeCalls],
      subscription: (await app.store.getSubscription(account.tenantId))?.status ?? null,
      config: { ...(await app.store.getConfig(account.tenantId)), tenantId: "x", supportEmail: "x" },
    };
  }

  it("the sign-up flow is the same with the flag off as before, even for an email on the list", async () => {
    const off = await start(OFF);
    // A grant written straight to the table: with the flag off nothing reads it.
    await off.store.upsertCreatorGrant({ id: "00000000-0000-4000-8000-000000000002", email: "maya@creator.example", plan: "team", endsAt: "2027-01-28T05:00:00.000Z", note: "", at: "2026-12-02T15:00:00.000Z" });
    const withGrant = await signupFlow(off, "maya@creator.example");
    expect(withGrant).toMatchObject({ status: 303, location: "https://checkout.stripe.com/c/pay/cs_synthetic", stripeCalls: ["POST checkout/sessions"], subscription: null });
    expect((await off.store.getCreatorGrantByEmail("maya@creator.example"))!.claimedTenantId).toBeNull();
    // And a password sign-up for it goes to the card page, not the confirmation page.
    const { cookie } = await startSignup(off.baseUrl, { email: "ana@creator.example" });
    await off.store.upsertCreatorGrant({ id: "00000000-0000-4000-8000-000000000003", email: "ana@creator.example", plan: "solo", endsAt: "2027-01-28T05:00:00.000Z", note: "", at: "2026-12-02T15:00:00.000Z" });
    expect((await off.form("/signup", { businessName: "Ana Electric", phone: "5555550125" }, { cookie })).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_synthetic");
    // Off vs on (an email not on the list): the same pages, redirects, Stripe calls and shop.
    const flowOff = await signupFlow(await start(OFF), "nobody@shop.example");
    const flowOn = await signupFlow(await start(ON), "nobody@shop.example");
    expect(flowOn).toEqual(flowOff);
  });

  it("no admin section and no admin routes with the flag off", async () => {
    const app = await start(OFF);
    expect(await app.adminPage()).not.toContain("Creator access");
    expect((await app.grant("maya@creator.example")).status).toBe(404);
    expect(await app.store.listCreatorGrants(10)).toEqual([]);
    expect(await app.handler.runCreatorAccess()).toEqual({ ended: 0, failed: 0 });
  });

  it("SMS consent wording, its version and the sign-up opt-in markup are byte-identical with the flag on", async () => {
    const page = async (extra: Record<string, string>) => {
      const app = await start(extra);
      const { cookie } = await startSignup(app.baseUrl, { email: "same@shop.example" });
      return (await (await fetch(`${app.baseUrl}/signup`, { headers: { cookie } })).text()).replace(/value="[A-Za-z0-9_-]{20,}"/g, "x");
    };
    const off = await page(OFF);
    expect(await page(ON)).toBe(off);
    expect(off).toContain("STOP");
    expect(SMS_CONSENT_VERSION).toBe("2026-11-23.2");
  });
});

describe("free creator access: the founder admin page", () => {
  it("adds many emails at once (Solo, 8 weeks by default), lists each one's status, and needs the admin session's CSRF", async () => {
    const app = await start(ON);
    const page = await app.adminPage();
    expect(page).toContain('id="creator-access"');
    expect(page).toContain('<option value="solo" selected>Solo</option>');
    expect(page).toContain('value="2027-01-27"');
    const added = await app.grant("a@creator.example\nb@creator.example, nope", { note: "TikTok batch 1" });
    expect(added.headers.get("location")).toBe("/admin/owners?creators=added_2_0_1#creator-access");
    const listed = await (await fetch(`${app.baseUrl}/admin/owners?creators=added_2_0_1`, { headers: { authorization: `Bearer ${ADMIN}` } })).text();
    expect(listed).toContain("Added 2; 1 skipped (not an email).");
    expect(listed.match(/<td>pending<\/td>/g)).toHaveLength(2);
    expect(listed).toContain("TikTok batch 1");
    // A signed-in admin browser must send the page's CSRF token.
    const login = await app.form("/admin/login", { token: ADMIN });
    const adminCookie = cookieOf(login, "afo_admin")!;
    expect((await app.form("/admin/creators", { emails: "c@creator.example", plan: "solo", ends: "2027-01-27" }, { cookie: adminCookie })).status).toBe(403);
    const csrf = /name="csrf" value="([^"]+)"/.exec(await (await fetch(`${app.baseUrl}/admin/owners`, { headers: { cookie: adminCookie } })).text())![1]!;
    expect((await app.form("/admin/creators", { emails: "c@creator.example", plan: "fleet", ends: "2027-01-27", csrf }, { cookie: adminCookie })).status).toBe(303);
    expect(await app.store.getCreatorGrantByEmail("c@creator.example")).toMatchObject({ plan: "fleet" });
    // Nobody else.
    expect((await app.form("/admin/creators", { emails: "d@creator.example", plan: "solo", ends: "2027-01-27" })).status).toBe(401);
    expect(await app.store.getCreatorGrantByEmail("d@creator.example")).toBeNull();
  });
});
