import { createHmac, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { parseEmailBody } from "../src/adapters/resend.js";
import { SMS_CONSENT_VERSION } from "../src/admin/footer.js";
import { CreatorAccess } from "../src/application/creator-access.js";
import { recordFirstPaid } from "../src/application/billing-jobs.js";
import { runRetentionCycle } from "../src/application/retention.js";
import { UsageAlertService } from "../src/application/usage-alerts.js";
import { demoEnvironment } from "../src/config/environment.js";
import { creatorEndsAt, creatorGrantState, defaultCreatorEndDate, normalizeCreatorEmail, parseCreatorEmails } from "../src/domain/creator-access.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { SubscriptionRecord } from "../src/domain/models.js";
import { planCatalog } from "../src/domain/plans.js";
import { createRequestHandler, type FrontOfficeHandler } from "../src/http/app.js";
import { startSignup } from "./signup-steps.js";
import { withCatalogPrices } from "./support/stripe-prices.js";

/**
 * Free creator access (CREATOR_ACCESS_ENABLED): emails added on /admin/owners get a plan with no card until an end
 * date, claimed by a shop with no billing history at the moment its owner proves the email. Stripe and email are
 * stubs: nothing leaves the process. Synthetic emails and 555 numbers only.
 */
const WEBHOOK_SECRET = "whsec_synthetic_abcdefghijklmnopqrstuvwxyz";
const STRIPE_ENV = { STRIPE_SECRET_KEY: "sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, STRIPE_PRICE_ID_SOLO: "price_solo_synthetic", STRIPE_PRICE_ID_TEAM: "price_team_synthetic", STRIPE_PRICE_ID_FLEET: "price_fleet_synthetic" };
const EMAIL_ENV = { RESEND_API_KEY: "re_synthetic", RESEND_FROM_EMAIL: "alerts@example.test" };
const ON = { ...STRIPE_ENV, ...EMAIL_ENV, CREATOR_ACCESS_ENABLED: "true" };
const OFF = { ...STRIPE_ENV, ...EMAIL_ENV };
const ADMIN = "admin-token-abcdefghijklmnopqrstuvwxyz";
const START = Date.parse("2026-12-02T15:00:00.000Z");
const ENDS = "2027-01-28T05:00:00.000Z";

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
  /** Runs once, while Stripe is answering the next Checkout expire (a payment landing mid-claim). */
  const hooks: { onExpire?: (() => Promise<unknown>) | undefined; pending: Array<Promise<unknown>> } = { pending: [] };
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    stripeCalls.push(`${init?.method ?? "GET"} ${url.replace("https://api.stripe.com/v1/", "")}`);
    if (url.endsWith("/checkout/sessions") && init?.method === "POST") return new Response(JSON.stringify({ id: "cs_synthetic", url: "https://checkout.stripe.com/c/pay/cs_synthetic" }));
    if (/\/checkout\/sessions\/[^/]+\/expire$/.test(url) && init?.method === "POST") {
      const run = hooks.onExpire;
      hooks.onExpire = undefined;
      if (run) {
        hooks.pending.push(run());
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return Response.json({ status: "expired" });
    }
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
    baseUrl, store, stripeCalls, logs, handler, subscriptions, form, hooks,
    now: () => nowMs,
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

/** "Email me a sign-in link", opened and tapped in this browser: Google and Microsoft land the same way (a proof now). */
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

/** A password sign-up (proves nothing about the email): it lands on Stripe's card page and never pays. */
async function passwordSignup(app: App, email: string): Promise<Response> {
  const { cookie } = await startSignup(app.baseUrl, { email, password: "synthetic-pass-1" });
  return app.form("/signup", { businessName: "Synthetic Plumbing", phone: "5555550124" }, { cookie });
}

async function dashboard(app: App, session: string) {
  return await (await fetch(`${app.baseUrl}/api/app/dashboard`, { headers: { cookie: session } })).json() as { csrf: string; paid: boolean; needsCard: boolean; billing: { status: string; creatorUntil: string | null }; usage: { extraCalls: number; extraCents: number } };
}

const owner = async (app: App, email: string) => (await app.store.getOwnerAccountByEmail(email))!;
const stamp = (iso: string): SubscriptionRecord["providerEventCreatedAt"] => iso;

describe("free creator access: the grant", () => {
  it("emails parse from a paste (one per line, commas, any case), deduplicated; anything else is counted, never echoed", () => {
    expect(parseCreatorEmails(" Maya@Creator.example\nleo@creator.example, maya@creator.example;not-an-email  sam@creator.example ")).toEqual({ emails: ["maya@creator.example", "leo@creator.example", "sam@creator.example"], invalid: 1 });
    expect(normalizeCreatorEmail("  Maya@Creator.Example ")).toBe("maya@creator.example");
  });

  it("ends at the midnight after the chosen day in New York (winter and summer); impossible dates and past days are refused", () => {
    const now = new Date(START);
    expect(creatorEndsAt("2027-01-27", now)).toEqual({ endsAt: ENDS });
    expect(creatorEndsAt("2027-07-04", now)).toEqual({ endsAt: "2027-07-05T04:00:00.000Z" });
    expect(creatorEndsAt("2027-02-31", now)).toEqual({ error: "not_a_date" });
    expect(creatorEndsAt("2027-13-01", now)).toEqual({ error: "not_a_date" });
    expect(creatorEndsAt("Jan 27", now)).toEqual({ error: "not_a_date" });
    expect(creatorEndsAt("2026-12-01", now)).toEqual({ error: "not_after_today" });
    expect(defaultCreatorEndDate(now)).toBe("2027-01-27");
  });

  it("the admin page refuses an impossible date with a clear message, and adds nothing", async () => {
    const app = await start(ON);
    const refused = await app.grant("maya@creator.example", { ends: "2027-02-31" });
    expect(refused.headers.get("location")).toBe("/admin/owners?creators=not_a_date#creator-access");
    expect(await app.store.getCreatorGrantByEmail("maya@creator.example")).toBeNull();
    const page = await (await fetch(`${app.baseUrl}/admin/owners?creators=not_a_date`, { headers: { authorization: `Bearer ${ADMIN}` } })).text();
    expect(page).toMatch(/That date doesn(?:'|&#39;|&#x27;)t exist\. Pick a real date\./);
  });

  it("one grant, one shop: a claimed grant can't be claimed by another shop", async () => {
    const store = new InMemoryStore();
    await store.upsertCreatorGrant({ id: randomUUID(), email: "one@creator.example", plan: "solo", endsAt: ENDS, note: "", at: "2026-12-02T15:00:00.000Z" });
    expect(await store.claimCreatorGrant("one@creator.example", "shop_a", "2026-12-02T16:00:00.000Z")).toMatchObject({ claimedTenantId: "shop_a" });
    expect(await store.claimCreatorGrant("one@creator.example", "shop_b", "2026-12-02T16:00:00.000Z")).toBeNull();
    expect(await store.claimCreatorGrant("one@creator.example", "shop_a", "2026-12-03T16:00:00.000Z")).toMatchObject({ claimedTenantId: "shop_a", claimedAt: "2026-12-02T16:00:00.000Z" });
  });
});

describe("free creator access: claimed only at a proof of the email, by a shop with no billing history", () => {
  it("a granted email proven at sign-up skips Checkout: no Stripe call, no customer, the grant's plan, setup next", async () => {
    const app = await start(ON);
    expect((await app.grant("Maya@Creator.example", { plan: "team" })).status).toBe(303);
    const made = await provenSignup(app, "maya@creator.example", "solo");
    expect(made.status).toBe(303);
    expect(made.headers.get("location")).toBe("/app/start");
    expect(app.stripeCalls).toEqual([]);
    const account = await owner(app, "maya@creator.example");
    // Stripe's event-ordering stamp is untouched (none yet): any real Stripe event still applies.
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator", providerCustomerId: null, providerSubscriptionId: null, currentPeriodEnd: ENDS, providerEventCreatedAt: "1970-01-01T00:00:00.000Z" });
    // The grant's plan, not the one picked at sign-up: Team's calls and limits.
    expect(await app.store.getConfig(account.tenantId)).toMatchObject({ planId: "team", includedCalls: 250, unlimitedCalls: false });
    const model = await dashboard(app, cookieOf(made, "afo_owner")!);
    expect(model).toMatchObject({ paid: true, needsCard: false, billing: { status: "creator", creatorUntil: ENDS } });
    // The admin list says which shop has it; the email is never in a log line.
    expect(await app.adminPage()).toContain(`Active</span><small>On <strong>Synthetic Air</strong> <code>${account.tenantId}</code></small>`);
    expect(JSON.stringify(app.logs)).not.toContain("creator.example");
    expect(app.logs.some((entry) => entry.event === "creator_access_claimed" && entry.via === "sign_up:email_link")).toBe(true);
  });

  it("an unpaid sign-up (card page opened, never paid) claims it at its next proven sign-in; the open card page is expired at Stripe first", async () => {
    const app = await start(ON);
    expect((await passwordSignup(app, "leo@creator.example")).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_synthetic");
    const account = await owner(app, "leo@creator.example");
    await app.grant("leo@creator.example");
    // Adding it applies nothing: the creator proves the email by signing in.
    expect((await app.store.getCreatorGrantByEmail("leo@creator.example"))!.claimedTenantId).toBeNull();
    app.stripeCalls.length = 0;
    const signedIn = await provenEmail(app, "leo@creator.example");
    expect(signedIn.status).toBe(303);
    expect(app.stripeCalls).toEqual(["POST checkout/sessions/cs_synthetic/expire"]);
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator", providerCustomerId: null });
    expect(await app.store.getIntegrationSecret(account.tenantId, "stripe", "open_checkout")).toBeNull();
    expect(await dashboard(app, cookieOf(signedIn, "afo_owner")!)).toMatchObject({ paid: true, needsCard: false });
  });

  it("a stored verified flag is not a proof: a password sign-in never claims, and neither does the admin's Add", async () => {
    const app = await start(ON);
    await passwordSignup(app, "old@creator.example");
    const account = await owner(app, "old@creator.example");
    // As migration 016 left some password-only accounts: marked verified, with no proof of the mailbox.
    await app.store.markOwnerEmailVerified(account.id, "2026-11-01T00:00:00.000Z", null);
    await app.grant("old@creator.example");
    expect((await app.form("/login", { email: "old@creator.example", password: "synthetic-pass-1" })).status).toBe(303);
    expect((await app.store.getCreatorGrantByEmail("old@creator.example"))!.claimedTenantId).toBeNull();
    expect(await app.store.getSubscription(account.tenantId)).toBeNull();
    // Proving it now (the sign-in link) does.
    await provenEmail(app, "old@creator.example");
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator" });
  });

  it("an unproven password sign-up gets the confirmation email (not the card page); the confirmed link claims it and the password still works", async () => {
    const app = await start(ON);
    await app.grant("ana@creator.example");
    const made = await passwordSignup(app, "ana@creator.example");
    expect(made.status).toBe(200);
    const page = await made.text();
    expect(page).toContain("Your free creator access starts when you confirm your email.");
    expect(page).not.toContain("—");
    expect(app.stripeCalls).toEqual([]);
    const account = await owner(app, "ana@creator.example");
    expect(await app.store.getSubscription(account.tenantId)).toBeNull();
    expect((await app.form("/login", { email: "ana@creator.example", password: "synthetic-pass-1" })).status).toBe(303);
    expect((await app.store.getCreatorGrantByEmail("ana@creator.example"))!.claimedTenantId).toBeNull();
    const confirm = [...app.store.notifications.values()].find((item) => item.idempotencyKey.startsWith("email-confirm:"))!;
    expect(parseEmailBody(confirm.body).subject).toBe("Confirm your Call Otto email");
    const link = /(\/app\/confirm-email\?token=[A-Za-z0-9_%-]+)/.exec(confirm.body)![1]!;
    const confirmed = await fetch(`${app.baseUrl}${link}`, { redirect: "manual", headers: { cookie: cookieOf(made, "afo_owner")! } });
    expect(confirmed.headers.get("location")).toBe("/app/start");
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator" });
    expect((await app.form("/login", { email: "ana@creator.example", password: "synthetic-pass-1" })).status).toBe(303);
  });

  it("a shop with billing history never claims (paying, cancelled, past due, an unfinished subscription, ever paid); the admin row says so", async () => {
    const app = await start(ON);
    const histories: Array<[string, Partial<SubscriptionRecord> | null, boolean]> = [
      ["paying@creator.example", { status: "active", providerCustomerId: "cus_a", providerSubscriptionId: "sub_a" }, false],
      ["cancelled@creator.example", { status: "canceled", providerCustomerId: "cus_b", providerSubscriptionId: "sub_b" }, false],
      ["pastdue@creator.example", { status: "past_due", providerCustomerId: "cus_c", providerSubscriptionId: "sub_c" }, false],
      ["started@creator.example", { status: "incomplete", providerCustomerId: null, providerSubscriptionId: "sub_d" }, false],
      ["customer@creator.example", { status: "not_started", providerCustomerId: "cus_e", providerSubscriptionId: null }, false],
      ["paidonce@creator.example", null, true],
    ];
    for (const [email, subscription, paidOnce] of histories) {
      // Accounts made before (straight in the store: the sign-up limits allow only a few sign-ups an hour).
      const tenantId = `shop_${randomUUID()}`;
      await app.store.createOwnerWorkspace({ account: { id: randomUUID(), tenantId, email, displayName: "Synthetic Owner", passwordHash: "x", status: "pending_activation", emailVerifiedAt: null, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }, config: createDemoConfig(tenantId), ownerPhone: "+15555550124" });
      const account = await owner(app, email);
      const at = stamp("2026-11-01T00:00:00.000Z");
      if (subscription) await app.store.saveSubscription({ tenantId: account.tenantId, providerCustomerId: null, providerSubscriptionId: null, status: "not_started", currentPeriodEnd: null, providerEventCreatedAt: at, createdAt: at, updatedAt: at, ...subscription });
      if (paidOnce) await recordFirstPaid(app.store, account.tenantId, at);
      await app.grant(email);
      await provenEmail(app, email);
      expect((await app.store.getCreatorGrantByEmail(email))!.claimedTenantId, email).toBeNull();
      expect((await app.store.getSubscription(account.tenantId))?.status ?? null, email).not.toBe("creator");
    }
    expect(app.logs.filter((entry) => entry.event === "creator_access_billing_history")).toHaveLength(histories.length);
    expect((await app.adminPage()).match(/Won’t start<\/span><small>This email already has billing history\.<\/small>/g)).toHaveLength(histories.length);
  });

  it("a card page already paid when the grant would apply: not claimed (the payment makes it a paying shop)", async () => {
    const app = await start(ON);
    await passwordSignup(app, "paid@creator.example");
    const account = await owner(app, "paid@creator.example");
    await app.grant("paid@creator.example");
    let asked = 0;
    // Stripe answers the expire: that session was already completed.
    const creator = new CreatorAccess(app.store, { now: () => new Date(app.now()) }, {
      enabled: true, plans: planCatalog(demoEnvironment({})), lapse: async () => undefined, restore: async () => undefined, log: () => undefined,
      expireCheckout: async () => { asked += 1; return "complete"; },
    });
    expect(await creator.apply(account, { method: "email_link", at: "sign_in" })).toBeNull();
    expect(asked).toBe(1);
    expect((await app.store.getCreatorGrantByEmail("paid@creator.example"))!.claimedTenantId).toBeNull();
    expect(await app.store.getSubscription(account.tenantId)).toBeNull();
  });

  it("an email with no grant still gets the normal card wall; so does a grant that ended or was removed", async () => {
    const app = await start(ON);
    expect((await provenSignup(app, "nobody@shop.example")).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_synthetic");
    await app.grant("late@creator.example");
    await app.grant("gone@creator.example");
    await app.remove((await app.store.getCreatorGrantByEmail("gone@creator.example"))!.id);
    app.setNow("2027-01-28T05:00:00.000Z");
    expect((await provenSignup(app, "late@creator.example")).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_synthetic");
    expect((await provenSignup(app, "gone@creator.example")).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_synthetic");
    for (const email of ["nobody@shop.example", "late@creator.example", "gone@creator.example"]) {
      expect((await app.store.getSubscription((await owner(app, email)).tenantId))?.status ?? null, email).not.toBe("creator");
    }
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

  it("at the end date the hourly pass puts a live shop on the paywall: paused for billing, the lapse text, the normal Checkout", async () => {
    const app = await start(ON);
    const { account } = await liveCreator(app, "maya@creator.example");
    expect(await app.handler.runCreatorAccess()).toEqual({ ended: 0, failed: 0 });
    app.setNow(ENDS);
    expect(await app.handler.runCreatorAccess()).toEqual({ ended: 1, failed: 0 });
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator_ended", providerCustomerId: null, providerSubscriptionId: null, providerEventCreatedAt: "1970-01-01T00:00:00.000Z" });
    expect(await app.store.getConfig(account.tenantId)).toMatchObject({ paused: true, pausedForBilling: true });
    const text = [...app.store.notifications.values()].find((item) => item.idempotencyKey.startsWith(`billing-lapse:${account.tenantId}:creator-end:`))!;
    expect(text.body).toContain("Your plan isn't active, so Otto is paused");
    expect((await app.store.getCreatorGrantByEmail("maya@creator.example"))!.endedAt).toBe(ENDS);
    // Eight weeks on, they sign in again (nothing brings the grant back): the plan isn't active.
    const again = cookieOf(await provenEmail(app, "maya@creator.example"), "afo_owner")!;
    expect(await dashboard(app, again)).toMatchObject({ paid: false, billing: { status: "creator_ended", creatorUntil: null } });
    // Done: the next pass doesn't even look at it.
    expect(await app.handler.runCreatorAccess()).toEqual({ ended: 0, failed: 0 });
    const { csrf } = await dashboard(app, again);
    const checkout = await app.form("/app/billing/checkout", { csrf, plan: "solo" }, { cookie: again });
    expect(checkout.headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_synthetic");
    expect(await app.adminPage()).toMatch(/<td data-label="Status"><span class="badge">Ended<\/span><\/td>/);
  });

  it("ending it never starts the cancelled-shop data deletion: the retention job deletes nothing, however long after", async () => {
    const app = await start(ON);
    const { account } = await liveCreator(app, "maya@creator.example");
    app.setNow(ENDS);
    await app.handler.runCreatorAccess();
    const deleted: string[] = [];
    const deletion = { deleteExpired: async (tenantId: string) => { deleted.push(tenantId); return { deleted: 0, failed: 0 }; } };
    // Long past the 30-day window.
    await runRetentionCycle(app.store, new Date(Date.parse(ENDS) + 120 * 24 * 60 * 60_000), deletion);
    expect(deleted).not.toContain(account.tenantId);
    // A shop that cancelled a paid plan as long ago is still cleaned up (the job itself runs).
    await app.store.saveSubscription({ ...(await app.store.getSubscription(account.tenantId))!, status: "canceled" });
    await runRetentionCycle(app.store, new Date(Date.parse(ENDS) + 120 * 24 * 60 * 60_000), deletion);
    expect(deleted).toContain(account.tenantId);
  });

  it("Remove cuts it off at once (not at the next pass); a shop never switched on goes back to the card step", async () => {
    const app = await start(ON);
    await app.grant("leo@creator.example");
    const made = await provenSignup(app, "leo@creator.example");
    const account = await owner(app, "leo@creator.example");
    const grant = (await app.store.getCreatorGrantByEmail("leo@creator.example"))!;
    const removed = await app.remove(grant.id);
    expect(removed.headers.get("location")).toBe("/admin/owners?creators=removed#creator-access");
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator_ended" });
    expect(await dashboard(app, cookieOf(made, "afo_owner")!)).toMatchObject({ paid: false, needsCard: true });
    expect(creatorGrantState((await app.store.getCreatorGrant(grant.id))!, new Date(START))).toBe("removed");
    await provenEmail(app, "leo@creator.example");
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator_ended" });
  });

  it("added again, a removed creator claims it back at the next proof (the paused line turns back on); a renewal moves the end date at once", async () => {
    const app = await start(ON);
    const { account } = await liveCreator(app, "maya@creator.example");
    await app.grant("maya@creator.example", { ends: "2027-02-10" });
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator", currentPeriodEnd: "2027-02-11T05:00:00.000Z" });
    await app.remove((await app.store.getCreatorGrantByEmail("maya@creator.example"))!.id);
    expect(await app.store.getConfig(account.tenantId)).toMatchObject({ paused: true, pausedForBilling: true });
    await app.grant("maya@creator.example", { ends: "2027-03-01" });
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator_ended" });
    await provenEmail(app, "maya@creator.example");
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator", currentPeriodEnd: "2027-03-02T05:00:00.000Z" });
    expect(await app.store.getConfig(account.tenantId)).toMatchObject({ paused: false, pausedForBilling: false });
  });

  it("the hourly pass pages through every due grant (never just the newest few thousand)", async () => {
    const store = new InMemoryStore();
    const at = "2026-12-01T00:00:00.000Z";
    for (let index = 0; index < 450; index += 1) {
      const tenantId = `shop_${index}`;
      const grant = await store.upsertCreatorGrant({ id: randomUUID(), email: `c${index}@creator.example`, plan: "solo", endsAt: "2026-12-02T00:00:00.000Z", note: "", at });
      await store.claimCreatorGrant(grant.email, tenantId, "2026-12-01T12:00:00.000Z");
      await store.saveSubscription({ tenantId, providerCustomerId: null, providerSubscriptionId: null, status: "creator", currentPeriodEnd: grant.endsAt, providerEventCreatedAt: "1970-01-01T00:00:00.000Z", createdAt: at, updatedAt: at });
    }
    const pages: number[] = [];
    const list = store.listDueCreatorGrants.bind(store);
    store.listDueCreatorGrants = async (now, after, limit) => { const page = await list(now, after, limit); pages.push(page.length); return page; };
    const creator = new CreatorAccess(store, { now: () => new Date(START) }, { enabled: false, plans: planCatalog(demoEnvironment({})), lapse: async () => undefined, restore: async () => undefined, expireCheckout: async () => "none", log: () => undefined });
    expect(await creator.runOnce()).toEqual({ ended: 450, failed: 0 });
    expect(pages).toEqual([200, 200, 50]);
    for (let index = 0; index < 450; index += 1) expect((await store.getSubscription(`shop_${index}`))!.status).toBe("creator_ended");
    expect(await creator.runOnce()).toEqual({ ended: 0, failed: 0 });
  });
});

describe("free creator access: Stripe", () => {
  async function creatorShop(app: App) {
    await app.grant("maya@creator.example");
    const made = await provenSignup(app, "maya@creator.example");
    return { account: await owner(app, "maya@creator.example"), session: cookieOf(made, "afo_owner")! };
  }

  it("an event that isn't a payment changes nothing: no status, no plan (a Fleet price can't come in through it)", async () => {
    const app = await start(ON);
    const { account } = await creatorShop(app);
    app.subscriptions.set("sub_old", { id: "sub_old", status: "canceled", customer: "cus_old", metadata: { tenant_id: account.tenantId }, items: { data: [{ price: { id: "price_fleet_synthetic", unit_amount: 29_900 } }] } });
    app.setNow("2026-12-02T16:00:00.000Z");
    const response = await app.webhook({ id: "evt_old", type: "customer.subscription.updated", created: Math.floor(app.now() / 1_000), data: { object: { id: "sub_old", status: "canceled", metadata: { tenant_id: account.tenantId }, items: { data: [{ price: { id: "price_fleet_synthetic" } }] } } } });
    expect(response.status).toBe(200);
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator", providerSubscriptionId: null });
    expect(await app.store.getConfig(account.tenantId)).toMatchObject({ planId: "solo", includedCalls: 60 });
    expect(app.logs.some((entry) => entry.event === "stripe_event_for_creator_shop_ignored")).toBe(true);
  });

  /** A paid invoice for this shop's subscription, as Stripe sends it. */
  const paidInvoice = (tenantId: string, id: string, createdMs: number) => ({
    id, type: "invoice.paid", created: Math.floor(createdMs / 1_000),
    data: { object: { id: `in_${id}`, amount_paid: 4_900, subscription: "sub_paid", status_transitions: { paid_at: Math.floor(createdMs / 1_000) }, parent: { subscription_details: { metadata: { tenant_id: tenantId } } } } },
  });
  const paidSubscription = (tenantId: string) => ({ id: "sub_paid", status: "active", customer: "cus_paid", current_period_end: Math.floor(Date.parse("2027-01-02T15:00:00.000Z") / 1_000), metadata: { tenant_id: tenantId }, items: { data: [{ price: { id: "price_solo_synthetic", unit_amount: 4_900 } }] } });

  it("a paid invoice makes a creator shop a paying shop (even one created before the claim and arriving after), and its grant never expires it", async () => {
    const app = await start(ON);
    const { account } = await creatorShop(app);
    app.subscriptions.set("sub_paid", paidSubscription(account.tenantId));
    const response = await app.webhook(paidInvoice(account.tenantId, "evt_paid", START - 60_000));
    expect(response.status).toBe(200);
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "active", providerSubscriptionId: "sub_paid", providerCustomerId: "cus_paid" });
    expect(await app.store.getIntegrationSecret(account.tenantId, "billing", "first_paid_at")).not.toBeNull();
    expect(await app.store.getCreatorGrantByEmail("maya@creator.example")).toMatchObject({ endedReason: "converted_to_paid" });
    expect(app.logs.some((entry) => entry.event === "creator_access_converted_to_paid")).toBe(true);
    expect(await app.adminPage()).toContain(`Paying now</span><small>Converted to a paid plan on <strong>Synthetic Air</strong> <code>${account.tenantId}</code></small>`);
    // At the grant's end date the pass doesn't touch a paying shop.
    app.setNow(ENDS);
    expect(await app.handler.runCreatorAccess()).toEqual({ ended: 0, failed: 0 });
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "active" });
    expect([...app.store.notifications.values()].some((item) => item.idempotencyKey.startsWith(`billing-lapse:${account.tenantId}:`))).toBe(false);
  });

  it("without a charge nothing converts it: trialing or active subscription events, or a checkout with nothing paid", async () => {
    const app = await start(ON);
    const { account } = await creatorShop(app);
    app.subscriptions.set("sub_trial", { id: "sub_trial", status: "trialing", customer: "cus_t", metadata: { tenant_id: account.tenantId }, items: { data: [{ price: { id: "price_team_synthetic", unit_amount: 14_900 } }] } });
    app.subscriptions.set("sub_free", { id: "sub_free", status: "active", customer: "cus_f", metadata: { tenant_id: account.tenantId }, items: { data: [{ price: { id: "price_fleet_synthetic", unit_amount: 29_900 } }] } });
    const at = Math.floor(START / 1_000) + 60;
    for (const event of [
      { id: "evt_trial", type: "customer.subscription.created", created: at, data: { object: { id: "sub_trial", status: "trialing", metadata: { tenant_id: account.tenantId } } } },
      { id: "evt_active", type: "customer.subscription.updated", created: at + 1, data: { object: { id: "sub_free", status: "active", metadata: { tenant_id: account.tenantId } } } },
      { id: "evt_checkout", type: "checkout.session.completed", created: at + 2, data: { object: { id: "cs_trial", mode: "subscription", subscription: "sub_trial", client_reference_id: account.tenantId, payment_status: "no_payment_required", amount_total: 0, metadata: { tenant_id: account.tenantId } } } },
    ]) {
      expect((await app.webhook(event)).status, event.id).toBe(200);
      expect(await app.store.getSubscription(account.tenantId), event.id).toMatchObject({ status: "creator", providerSubscriptionId: null });
      expect(await app.store.getConfig(account.tenantId), event.id).toMatchObject({ planId: "solo", includedCalls: 60 });
    }
    expect(app.stripeCalls.filter((call) => call.startsWith("GET subscriptions/"))).toEqual([]);
    expect((await app.store.getCreatorGrantByEmail("maya@creator.example"))!.endedAt).toBeNull();
  });

  it("a payment landing while the claim is expiring the open Checkout: the claim and the payment take turns, and the shop ends up paying", async () => {
    // Recorded straight in the store meanwhile: the claim checks again after Stripe answers and stops.
    const direct = await start(ON);
    await passwordSignup(direct, "race@creator.example");
    const first = await owner(direct, "race@creator.example");
    await direct.grant("race@creator.example");
    direct.hooks.onExpire = () => recordFirstPaid(direct.store, first.tenantId, new Date(START).toISOString());
    await provenEmail(direct, "race@creator.example");
    await Promise.all(direct.hooks.pending);
    expect(await direct.store.getSubscription(first.tenantId)).toBeNull();
    expect((await direct.store.getCreatorGrantByEmail("race@creator.example"))!.claimedTenantId).toBeNull();
    server?.close();
    server = null;
    // Its webhook meanwhile: it waits for the claim's billing lock, then makes the shop a paying shop.
    const app = await start(ON);
    await passwordSignup(app, "race@creator.example");
    const account = await owner(app, "race@creator.example");
    await app.grant("race@creator.example");
    app.subscriptions.set("sub_paid", paidSubscription(account.tenantId));
    app.hooks.onExpire = () => app.webhook(paidInvoice(account.tenantId, "evt_race", START));
    await provenEmail(app, "race@creator.example");
    const [paid] = await Promise.all(app.hooks.pending) as [Response];
    expect(paid.status).toBe(200);
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "active", providerSubscriptionId: "sub_paid" });
    expect((await app.store.getCreatorGrantByEmail("race@creator.example"))!.endedAt).not.toBeNull();
  });
});

describe("free creator access: a shop past it (creator_ended) and Stripe", () => {
  /** A live creator shop whose grant has ended: paused for billing, on the paywall. */
  async function endedShop(app: App) {
    await app.grant("maya@creator.example");
    await provenSignup(app, "maya@creator.example");
    const account = await owner(app, "maya@creator.example");
    await app.store.updateOwnerAccountStatus(account.id, "active", new Date(START).toISOString());
    await app.store.saveConfig({ ...await app.store.getConfig(account.tenantId), paused: false, ownerNotificationRefs: ["owner-primary"] });
    app.setNow(ENDS);
    await app.handler.runCreatorAccess();
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator_ended" });
    return account;
  }

  it("an unpaid subscription event (trialing or active, nothing charged) changes nothing: still ended, still paused, never paid", async () => {
    const app = await start(ON);
    const account = await endedShop(app);
    app.subscriptions.set("sub_trial", { id: "sub_trial", status: "trialing", customer: "cus_t", metadata: { tenant_id: account.tenantId }, items: { data: [{ price: { id: "price_team_synthetic", unit_amount: 14_900 } }] } });
    app.subscriptions.set("sub_free", { id: "sub_free", status: "active", customer: "cus_f", metadata: { tenant_id: account.tenantId }, items: { data: [{ price: { id: "price_solo_synthetic", unit_amount: 4_900 } }] } });
    const at = Math.floor(app.now() / 1_000);
    for (const event of [
      { id: "evt_e_trial", type: "customer.subscription.created", created: at, data: { object: { id: "sub_trial", status: "trialing", metadata: { tenant_id: account.tenantId } } } },
      { id: "evt_e_active", type: "customer.subscription.updated", created: at + 1, data: { object: { id: "sub_free", status: "active", metadata: { tenant_id: account.tenantId } } } },
      // A card-change form (setup mode) completing is not a plan Checkout.
      { id: "evt_e_setup", type: "checkout.session.completed", created: at + 2, data: { object: { id: "cs_setup", mode: "setup", status: "complete", client_reference_id: account.tenantId, metadata: { tenant_id: account.tenantId } } } },
    ]) {
      expect((await app.webhook(event)).status, event.id).toBe(200);
      expect(await app.store.getSubscription(account.tenantId), event.id).toMatchObject({ status: "creator_ended", providerSubscriptionId: null });
      expect(await app.store.getConfig(account.tenantId), event.id).toMatchObject({ paused: true, pausedForBilling: true, planId: "solo" });
    }
    expect(await app.store.getIntegrationSecret(account.tenantId, "billing", "first_paid_at")).toBeNull();
  });

  it("our own Checkout for the shop, completed (a trial's card taken, nothing charged yet), makes it a normal shop and turns the line back on", async () => {
    const app = await start(ON);
    const account = await endedShop(app);
    app.subscriptions.set("sub_trial", { id: "sub_trial", status: "trialing", customer: "cus_t", current_period_end: Math.floor(Date.parse("2027-02-11T05:00:00.000Z") / 1_000), metadata: { tenant_id: account.tenantId }, items: { data: [{ price: { id: "price_solo_synthetic", unit_amount: 4_900 } }] } });
    const response = await app.webhook({ id: "evt_e_checkout", type: "checkout.session.completed", created: Math.floor(app.now() / 1_000), data: { object: { id: "cs_synthetic", mode: "subscription", status: "complete", payment_status: "no_payment_required", amount_total: 0, subscription: "sub_trial", client_reference_id: account.tenantId, metadata: { tenant_id: account.tenantId } } } });
    expect(response.status).toBe(200);
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "trialing", providerSubscriptionId: "sub_trial", providerCustomerId: "cus_t" });
    expect(await app.store.getConfig(account.tenantId)).toMatchObject({ paused: false, pausedForBilling: false });
  });

  it("a paid invoice makes a shop past its creator access a normal paying shop", async () => {
    const app = await start(ON);
    const account = await endedShop(app);
    app.subscriptions.set("sub_paid", { id: "sub_paid", status: "active", customer: "cus_paid", metadata: { tenant_id: account.tenantId }, items: { data: [{ price: { id: "price_solo_synthetic", unit_amount: 4_900 } }] } });
    const at = Math.floor(app.now() / 1_000);
    const response = await app.webhook({ id: "evt_e_paid", type: "invoice.paid", created: at, data: { object: { id: "in_e", amount_paid: 4_900, subscription: "sub_paid", status_transitions: { paid_at: at }, parent: { subscription_details: { metadata: { tenant_id: account.tenantId } } } } } });
    expect(response.status).toBe(200);
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "active", providerSubscriptionId: "sub_paid" });
    expect(await app.store.getConfig(account.tenantId)).toMatchObject({ paused: false, pausedForBilling: false });
    expect(await app.store.getIntegrationSecret(account.tenantId, "billing", "first_paid_at")).not.toBeNull();
  });
});

describe("free creator access: a charge counts only when it is this shop's own", () => {
  /** Paid Checkouts that aren't the shop's own plan Checkout: neither its client reference nor our stored session. */
  const foreignCheckouts = (tenantId: string, at: number) => [
    // A paid subscription Checkout we didn't make for this shop (no client reference, not our stored session).
    { id: "evt_foreign", type: "checkout.session.completed", created: at, data: { object: { id: "cs_foreign", mode: "subscription", status: "complete", payment_status: "paid", amount_total: 4_900, subscription: "sub_foreign", metadata: { tenant_id: tenantId } } } },
    // A one-off payment-mode Checkout for the shop.
    { id: "evt_payment", type: "checkout.session.completed", created: at + 1, data: { object: { id: "cs_payment", mode: "payment", status: "complete", payment_status: "paid", amount_total: 1_000, client_reference_id: tenantId, metadata: { tenant_id: tenantId } } } },
  ];

  it("a creator shop: a foreign paid subscription Checkout and a payment-mode Checkout record nothing (no first payment, no billing history, no conversion)", async () => {
    const app = await start(ON);
    await app.grant("maya@creator.example");
    await provenSignup(app, "maya@creator.example");
    const account = await owner(app, "maya@creator.example");
    app.subscriptions.set("sub_foreign", { id: "sub_foreign", status: "active", customer: "cus_x", metadata: { tenant_id: account.tenantId }, items: { data: [{ price: { id: "price_fleet_synthetic", unit_amount: 29_900 } }] } });
    for (const event of foreignCheckouts(account.tenantId, Math.floor(START / 1_000) + 60)) {
      expect((await app.webhook(event)).status, event.id).toBe(200);
      expect(await app.store.getSubscription(account.tenantId), event.id).toMatchObject({ status: "creator", providerSubscriptionId: null });
      expect(await app.store.getIntegrationSecret(account.tenantId, "billing", "first_paid_at"), event.id).toBeNull();
      expect(await app.store.getConfig(account.tenantId), event.id).toMatchObject({ planId: "solo" });
    }
    expect((await app.store.getCreatorGrantByEmail("maya@creator.example"))!.endedAt).toBeNull();
    expect(app.logs.filter((entry) => entry.event === "stripe_charge_for_creator_shop_ignored")).toHaveLength(2);
    // No billing history was stamped: a renewal is still theirs at their next proof.
    await app.grant("maya@creator.example", { ends: "2027-03-01" });
    await provenEmail(app, "maya@creator.example");
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator", currentPeriodEnd: "2027-03-02T05:00:00.000Z" });
  });

  it("a creator_ended shop: the same Checkouts record nothing, and the creator can still claim the grant again", async () => {
    const app = await start(ON);
    await app.grant("leo@creator.example");
    await provenSignup(app, "leo@creator.example");
    const account = await owner(app, "leo@creator.example");
    await app.remove((await app.store.getCreatorGrantByEmail("leo@creator.example"))!.id);
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator_ended" });
    app.subscriptions.set("sub_foreign", { id: "sub_foreign", status: "active", customer: "cus_x", metadata: { tenant_id: account.tenantId }, items: { data: [{ price: { id: "price_solo_synthetic", unit_amount: 4_900 } }] } });
    for (const event of foreignCheckouts(account.tenantId, Math.floor(START / 1_000) + 60)) {
      expect((await app.webhook(event)).status, event.id).toBe(200);
      expect(await app.store.getSubscription(account.tenantId), event.id).toMatchObject({ status: "creator_ended", providerSubscriptionId: null });
      expect(await app.store.getIntegrationSecret(account.tenantId, "billing", "first_paid_at"), event.id).toBeNull();
    }
    await app.grant("leo@creator.example");
    await provenEmail(app, "leo@creator.example");
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator" });
  });

  it("a paid invoice for a subscription that isn't this shop's records nothing either", async () => {
    const app = await start(ON);
    await app.grant("ana@creator.example");
    await provenSignup(app, "ana@creator.example");
    const account = await owner(app, "ana@creator.example");
    app.subscriptions.set("sub_other", { id: "sub_other", status: "active", customer: "cus_o", metadata: { tenant_id: "shop_someone_else" }, items: { data: [{ price: { id: "price_solo_synthetic", unit_amount: 4_900 } }] } });
    const at = Math.floor(START / 1_000) + 60;
    const response = await app.webhook({ id: "evt_other_invoice", type: "invoice.paid", created: at, data: { object: { id: "in_o", amount_paid: 4_900, subscription: "sub_other", status_transitions: { paid_at: at }, metadata: { tenant_id: account.tenantId } } } });
    expect(response.status).toBe(200);
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator" });
    expect(await app.store.getIntegrationSecret(account.tenantId, "billing", "first_paid_at")).toBeNull();
  });
});

describe("free creator access: renewals and the expiry pass take turns", () => {
  it("a renewal landing while the pass is ending the shop: the grant isn't left marked ended, the creator gets it back at their next proof, and it ends again at its new date", async () => {
    const store = new InMemoryStore();
    const tenantId = `shop_${randomUUID()}`;
    const email = "maya@creator.example";
    const made = "2026-11-01T00:00:00.000Z";
    await store.createOwnerWorkspace({ account: { id: randomUUID(), tenantId, email, displayName: "Synthetic Owner", passwordHash: "x", status: "active", emailVerifiedAt: made, createdAt: made, updatedAt: made }, config: createDemoConfig(tenantId), ownerPhone: "+15555550124" });
    let nowMs = Date.parse(ENDS);
    let renewal: Promise<unknown> | null = null;
    const lapses: string[] = [];
    const creator: CreatorAccess = new CreatorAccess(store, { now: () => new Date(nowMs) }, {
      enabled: true, plans: planCatalog(demoEnvironment({})), restore: async () => undefined, expireCheckout: async () => "none", log: () => undefined,
      // While the pass is moving the line (inside its lock), the admin adds the email again with a later date.
      lapse: async (shop) => {
        lapses.push(shop);
        if (!renewal) renewal = creator.add({ text: email, plan: "solo", endsAt: "2027-03-02T05:00:00.000Z", note: "" });
        await new Promise((resolve) => setTimeout(resolve, 30));
      },
    });
    await store.upsertCreatorGrant({ id: randomUUID(), email, plan: "solo", endsAt: ENDS, note: "", at: made });
    await store.claimCreatorGrant(email, tenantId, made);
    await store.saveSubscription({ tenantId, providerCustomerId: null, providerSubscriptionId: null, status: "creator", currentPeriodEnd: ENDS, providerEventCreatedAt: "1970-01-01T00:00:00.000Z", createdAt: made, updatedAt: made });
    expect(await creator.runOnce()).toEqual({ ended: 1, failed: 0 });
    await renewal;
    // The pass ended the shop first; the renewal then came in after it, and nothing is left marked ended.
    expect(await store.getSubscription(tenantId)).toMatchObject({ status: "creator_ended" });
    expect(await store.getCreatorGrantByEmail(email)).toMatchObject({ endsAt: "2027-03-02T05:00:00.000Z", endedAt: null, endedReason: null });
    // The creator signs in with a proof: theirs again.
    const account = (await store.getOwnerAccountByEmail(email))!;
    expect(await creator.apply(account, { method: "email_link", at: "sign_in" })).not.toBeNull();
    expect(await store.getSubscription(tenantId)).toMatchObject({ status: "creator", currentPeriodEnd: "2027-03-02T05:00:00.000Z" });
    // And at the new date the pass ends it again.
    nowMs = Date.parse("2027-03-02T05:00:00.000Z");
    expect(await creator.runOnce()).toEqual({ ended: 1, failed: 0 });
    expect(await store.getSubscription(tenantId)).toMatchObject({ status: "creator_ended" });
    expect(lapses).toEqual([tenantId, tenantId]);
  });

  it("a grant renewed before its date (re-added with a later one) isn't ended at the old date, and is at the new one", async () => {
    const app = await start(ON);
    await app.grant("leo@creator.example");
    await provenSignup(app, "leo@creator.example");
    const account = await owner(app, "leo@creator.example");
    await app.grant("leo@creator.example", { ends: "2027-02-10" });
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator", currentPeriodEnd: "2027-02-11T05:00:00.000Z" });
    app.setNow(ENDS);
    expect(await app.handler.runCreatorAccess()).toEqual({ ended: 0, failed: 0 });
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator" });
    expect((await app.store.getCreatorGrantByEmail("leo@creator.example"))!.endedAt).toBeNull();
    app.setNow("2027-02-11T05:00:00.000Z");
    expect(await app.handler.runCreatorAccess()).toEqual({ ended: 1, failed: 0 });
    expect(await app.store.getSubscription(account.tenantId)).toMatchObject({ status: "creator_ended" });
    expect(await app.store.getCreatorGrantByEmail("leo@creator.example")).toMatchObject({ endedReason: "ended" });
  });
});

describe("free creator access: the shop's plan", () => {
  it("never billed: no plan change, no billing page, no paid add-ons (recordings, Chase), and no Stripe call", async () => {
    const app = await start({ ...ON, CHASE_ENABLED: "true", STRIPE_PRICE_ID_CHASE_SOLO: "price_chase_solo_synthetic", STRIPE_PRICE_ID_RECORDINGS_SOLO: "price_rec_solo_synthetic" });
    await app.grant("maya@creator.example");
    const made = await provenSignup(app, "maya@creator.example");
    const session = cookieOf(made, "afo_owner")!;
    const { csrf } = await dashboard(app, session);
    const json = (path: string, body: unknown) => fetch(`${app.baseUrl}${path}`, { method: "POST", headers: { cookie: session, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify(body) });
    const change = await json("/api/app/billing/change", { plan: "fleet" });
    expect(change.status).toBe(409);
    expect((await change.json() as { error: string }).error).toBe("You’re on free creator access. Your plan stays as it is until it ends.");
    const recordings = await json("/api/app/recordings", { on: true });
    expect([recordings.status, (await recordings.json() as { error: string }).error]).toEqual([409, "Not included with creator access."]);
    const chase = await json("/api/app/chase", { on: true, reach: "call", attempts: 1, mode: "intake" });
    expect([chase.status, (await chase.json() as { error: string }).error]).toEqual([409, "Not included with creator access."]);
    const portal = await app.form("/app/billing/portal", { csrf }, { cookie: session, accept: "text/html" });
    expect(portal.headers.get("location")).toBe("/app/settings/plan");
    expect(app.stripeCalls).toEqual([]);
  });

  it("past the plan's calls: Otto keeps answering, no extra-call alert is sent, and creator_access_over_included is logged", async () => {
    const store = new InMemoryStore();
    await store.saveConfig({ ...createDemoConfig("shop_creator"), includedCalls: 60, ownerNotificationRefs: ["owner-primary"] });
    const at = "2026-12-02T15:00:00.000Z";
    const subscription: SubscriptionRecord = { tenantId: "shop_creator", providerCustomerId: null, providerSubscriptionId: null, status: "creator", currentPeriodEnd: ENDS, providerEventCreatedAt: at, createdAt: at, updatedAt: at };
    await store.saveSubscription(subscription);
    store.getUsageSummary = async (_tenant, periodStart, periodEnd) => ({ periodStart, periodEnd, billableCalls: 61, excludedSpamCalls: 0, excludedShortCalls: 0, billedMinutes: 120 });
    const logs: Array<Record<string, unknown>> = [];
    const alerts = new UsageAlertService(store, { now: () => new Date(at) }, "https://callotto.example", false, (entry) => { logs.push(entry); });
    expect(await alerts.check("shop_creator")).toBe(0);
    expect(store.notifications.size).toBe(0);
    expect(logs).toEqual([{ level: "info", event: "creator_access_over_included", tenantId: "shop_creator", counted: 61, included: 60 }]);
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
      shopPage: shopPage.replace(/value="[A-Za-z0-9_-]{20,}"/g, "x"),
      status: made.status,
      location: made.headers.get("location"),
      stripeCalls: [...app.stripeCalls],
      subscription: (await app.store.getSubscription(account.tenantId))?.status ?? null,
      config: { ...(await app.store.getConfig(account.tenantId)), tenantId: "x", supportEmail: "x" },
    };
  }

  it("the sign-up flow is the same with the flag off as before, even for an email on the list", async () => {
    const off = await start(OFF);
    await off.store.upsertCreatorGrant({ id: randomUUID(), email: "maya@creator.example", plan: "team", endsAt: ENDS, note: "", at: "2026-12-02T15:00:00.000Z" });
    expect(await signupFlow(off, "maya@creator.example")).toMatchObject({ status: 303, location: "https://checkout.stripe.com/c/pay/cs_synthetic", stripeCalls: ["POST checkout/sessions"], subscription: null });
    expect((await off.store.getCreatorGrantByEmail("maya@creator.example"))!.claimedTenantId).toBeNull();
    await off.store.upsertCreatorGrant({ id: randomUUID(), email: "ana@creator.example", plan: "solo", endsAt: ENDS, note: "", at: "2026-12-02T15:00:00.000Z" });
    expect((await passwordSignup(off, "ana@creator.example")).headers.get("location")).toBe("https://checkout.stripe.com/c/pay/cs_synthetic");
    const flowOff = await signupFlow(await start(OFF), "nobody@shop.example");
    const flowOn = await signupFlow(await start(ON), "nobody@shop.example");
    expect(flowOn).toEqual(flowOff);
  });

  it("the hourly pass with the flag off and no claimed grant: one existence check, no other read or write, no notice", async () => {
    const store = new InMemoryStore();
    const calls: string[] = [];
    const watched = new Proxy(store, { get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver) as unknown;
      return typeof value === "function" ? (...args: unknown[]) => { calls.push(String(key)); return (value as (...a: unknown[]) => unknown).apply(target, args); } : value;
    } });
    const lapses: string[] = [];
    const creator = new CreatorAccess(watched, { now: () => new Date(START) }, { enabled: false, plans: planCatalog(demoEnvironment({})), lapse: async (tenantId) => { lapses.push(tenantId); }, restore: async () => undefined, expireCheckout: async () => "none", log: () => undefined });
    // Pending grants (never claimed), one long past its date: still nothing.
    await store.upsertCreatorGrant({ id: randomUUID(), email: "old@creator.example", plan: "solo", endsAt: "2026-11-01T00:00:00.000Z", note: "", at: "2026-10-01T00:00:00.000Z" });
    calls.length = 0;
    expect(await creator.runOnce()).toEqual({ ended: 0, failed: 0 });
    expect(calls).toEqual(["hasClaimedCreatorGrants"]);
    expect(lapses).toEqual([]);
    // And through the app's worker hook: no notices, nothing saved.
    const app = await start(OFF);
    const before = { notifications: app.store.notifications.size, subscriptions: app.store.subscriptions.size };
    expect(await app.handler.runCreatorAccess()).toEqual({ ended: 0, failed: 0 });
    expect({ notifications: app.store.notifications.size, subscriptions: app.store.subscriptions.size }).toEqual(before);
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
    expect(added.headers.get("location")).toBe("/admin/owners?creators=added_2_1#creator-access");
    const listed = await (await fetch(`${app.baseUrl}/admin/owners?creators=added_2_1`, { headers: { authorization: `Bearer ${ADMIN}` } })).text();
    expect(listed).toContain("Added 2; 1 skipped (not an email). Each creator signs in with Google, Microsoft or an email link to start.");
    expect(listed.match(/Waiting for sign-in<\/span><\/td>/g)).toHaveLength(2);
    expect(listed).toContain("TikTok batch 1");
    const login = await app.form("/admin/login", { token: ADMIN });
    const adminCookie = cookieOf(login, "afo_admin")!;
    expect((await app.form("/admin/creators", { emails: "c@creator.example", plan: "solo", ends: "2027-01-27" }, { cookie: adminCookie })).status).toBe(403);
    const csrf = /name="csrf" value="([^"]+)"/.exec(await (await fetch(`${app.baseUrl}/admin/owners`, { headers: { cookie: adminCookie } })).text())![1]!;
    expect((await app.form("/admin/creators", { emails: "c@creator.example", plan: "fleet", ends: "2027-01-27", csrf }, { cookie: adminCookie })).status).toBe(303);
    expect(await app.store.getCreatorGrantByEmail("c@creator.example")).toMatchObject({ plan: "fleet" });
    expect((await app.form("/admin/creators", { emails: "d@creator.example", plan: "solo", ends: "2027-01-27" })).status).toBe(401);
    expect(await app.store.getCreatorGrantByEmail("d@creator.example")).toBeNull();
  });
});
