import { createHash, createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { demoEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";
import { metaEventId } from "../src/http/meta-conversions.js";

/**
 * Meta ad conversions (Brock, 12-04): the Pixel on the public pages and a Subscribe on the web card step's success page,
 * and the same Subscribe from the server (Conversions API) on the first completed plan checkout, deduplicated by
 * event_id. Nothing for Global Privacy Control, nothing for a sign-up made in the iPhone app. Synthetic ids only.
 */
const PIXEL = "123456789012345";
const TOKEN = "synthetic-capi-token-abcdefghijklmnop";
const WEBHOOK_SECRET = "whsec_synthetic_abcdefghijklmnopqrstuvwxyz";
const FBP = "fb.1.1764800000000.1234567890";
const FBC = "fb.1.1764800000000.SyntheticClickId_abc-123";
const APP_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 CallOttoApp/3";
const WEB_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

type Sent = { url: string; body: Record<string, unknown> };

describe("Meta conversions: Pixel and Conversions API", () => {
  let server: Server | null = null;
  afterEach(async () => { if (server) await new Promise<void>((resolve) => server!.close(() => resolve())); server = null; });

  async function start(extra: Record<string, string> = {}, options: { metaFails?: boolean; metaFailsFirst?: boolean } = {}) {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const webDir = await mkdtemp(join(tmpdir(), "afo-web-"));
    await mkdir(join(webDir, "assets"));
    await writeFile(join(webDir, "index.html"), '<!doctype html><html><head><title>Call Otto</title></head><body><div id="root"></div></body></html>');
    const sent: Sent[] = [];
    const meta = { failing: options.metaFails === true };
    // Checkout Sessions Stripe knows: id to the shop it was made for, all complete.
    const sessions = new Map<string, string>();
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://graph.facebook.com/")) {
        sent.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        if (meta.failing) throw new Error("synthetic network failure");
        if (options.metaFailsFirst && sent.length === 1) return Response.json({ error: { message: "synthetic outage" } }, { status: 503 });
        return Response.json({ events_received: 1 });
      }
      // Stripe is never reached for real: the sign-up's card step fails over to /app/start, which is all these need.
      const session = /^https:\/\/api\.stripe\.com\/v1\/checkout\/sessions\/([^/?]+)$/.exec(url)?.[1];
      if (session && sessions.has(session)) return Response.json({ id: session, status: "complete", payment_status: "paid", client_reference_id: sessions.get(session), subscription: "sub_synthetic" });
      if (url.startsWith("https://api.stripe.com/")) return Response.json({ error: { message: "synthetic stripe off" } }, { status: 400 });
      throw new Error(`Unexpected request in test: ${url}`);
    }) as typeof fetch;
    const env = demoEnvironment({
      ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz",
      PUBLIC_BASE_URL: "https://callotto.example", STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      STRIPE_SECRET_KEY: "sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_PRICE_ID_SOLO: "price_solo_synthetic",
      META_PIXEL_ID: PIXEL, META_CAPI_TOKEN: TOKEN, ...extra,
    });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: { now: () => new Date("2026-12-04T14:00:00.000Z") }, integrations: {}, logger: () => undefined, ownerWeb: { dir: webDir }, fetcher }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const signup = async (headers: Record<string, string> = {}, email = "owner@example.test", form: Record<string, string> = {}) => {
      const response = await fetch(`${baseUrl}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": WEB_UA, ...headers }, body: new URLSearchParams({ phone: "5555550123", businessName: "Synthetic Air", email, password: "synthetic-password-42", ...form }) });
      const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
      const account = (await store.getOwnerAccountByEmail(email))!;
      return { cookie, account };
    };
    const paid = (tenantId: string) => store.saveSubscription({ tenantId, providerCustomerId: "cus_synthetic", providerSubscriptionId: "sub_synthetic", status: "active", currentPeriodEnd: "2027-01-04T14:00:00.000Z", providerEventCreatedAt: "2026-12-04T14:00:00.000Z", createdAt: "2026-12-04T14:00:00.000Z", updatedAt: "2026-12-04T14:00:00.000Z" });
    const webhook = (event: unknown) => {
      const body = JSON.stringify(event);
      const timestamp = Math.floor(Date.parse("2026-12-04T14:00:00.000Z") / 1_000);
      const signature = createHmac("sha256", WEBHOOK_SECRET).update(`${timestamp}.${body}`).digest("hex");
      return fetch(`${baseUrl}/webhooks/stripe`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": `t=${timestamp},v1=${signature}` }, body });
    };
    const completed = (tenantId: string, id = "evt_synthetic_1", session = "cs_synthetic_session_1", extraObject: Record<string, unknown> = {}) => ({
      id, type: "checkout.session.completed", created: 1_764_856_800,
      data: { object: { id: session, object: "checkout.session", mode: "subscription", status: "complete", payment_status: "paid", client_reference_id: tenantId, metadata: { tenant_id: tenantId }, success_url: "https://callotto.example/app/start?checkout=success&session_id={CHECKOUT_SESSION_ID}", ...extraObject } },
    });
    return { baseUrl, store, sent, meta, sessions, signup, paid, webhook, completed };
  }

  it("loads no pixel anywhere without META_PIXEL_ID", async () => {
    const app = await start({ META_PIXEL_ID: "", META_CAPI_TOKEN: "" });
    for (const path of ["/", "/signup"]) {
      const response = await fetch(`${app.baseUrl}${path}`, { headers: { "user-agent": WEB_UA } });
      const html = await response.text();
      expect(html).not.toContain("meta-pixel");
      // The domain verification tag is not the pixel: it loads nothing and sends nothing.
      expect(html.replace(/<meta name="facebook-domain-verification" content="[^"]*">/, "")).not.toContain("facebook");
      expect(response.headers.get("content-security-policy")).not.toContain("facebook");
    }
    const owner = await app.signup();
    await app.paid(owner.account.tenantId);
    const success = await (await fetch(`${app.baseUrl}/app/start?checkout=success&session_id=cs_synthetic_session_1`, { headers: { cookie: owner.cookie, "user-agent": WEB_UA } })).text();
    expect(success).not.toContain("meta-pixel");
    expect(await app.store.getIntegrationSecret(owner.account.tenantId, "meta", "signup_attribution")).toBeNull();
  });

  it("puts the pixel on the public pages, allowed by the CSP, and never on other owner pages", async () => {
    const app = await start();
    for (const path of ["/", "/signup"]) {
      const response = await fetch(`${app.baseUrl}${path}`, { headers: { "user-agent": WEB_UA } });
      const html = await response.text();
      expect(html).toContain(`<meta name="meta-pixel-id" content="${PIXEL}">`);
      expect(html).toContain('<script src="/assets/meta-pixel.js" defer></script>');
      expect(html).not.toContain("meta-pixel-subscribe");
      const csp = response.headers.get("content-security-policy")!;
      expect(csp).toMatch(/script-src 'self'[^;]* https:\/\/connect\.facebook\.net/);
      expect(csp).toMatch(/img-src 'self'[^;]* https:\/\/www\.facebook\.com/);
      expect(csp).toMatch(/connect-src 'self'[^;]* https:\/\/www\.facebook\.com/);
    }
    // GPC set only in the page: the sign-up form carries gpc=1 on every render (signup-wizard.js).
    expect(await (await fetch(`${app.baseUrl}/assets/signup-wizard.js`)).text()).toContain('flag.name = "gpc"');
    const script = await fetch(`${app.baseUrl}/assets/meta-pixel.js`);
    expect(script.status).toBe(200);
    expect(await script.text()).toContain("globalPrivacyControl");
    const owner = await app.signup();
    await app.paid(owner.account.tenantId);
    for (const path of ["/app", "/app/start", "/app/settings"]) {
      const response = await fetch(`${app.baseUrl}${path}`, { headers: { cookie: owner.cookie, "user-agent": WEB_UA } });
      expect(await response.text()).not.toContain("meta-pixel");
      expect(response.headers.get("content-security-policy")).not.toContain("facebook");
    }
  });

  it("fires Subscribe with the plan's value and the checkout's event_id on the web success page", async () => {
    const app = await start();
    const owner = await app.signup({ cookie: `_fbp=${FBP}; _fbc=${FBC}` });
    await app.paid(owner.account.tenantId);
    // Only a session Stripe says is this shop's and complete: a made-up id, or another shop's, loads nothing.
    app.sessions.set("cs_synthetic_other_shop", "shop_someone_else");
    for (const id of ["cs_synthetic_made_up", "cs_synthetic_other_shop"]) {
      const other = await fetch(`${app.baseUrl}/app/start?checkout=success&session_id=${id}`, { headers: { cookie: owner.cookie, "user-agent": WEB_UA } });
      expect(await other.text()).not.toContain("meta-pixel");
    }
    app.sessions.set("cs_synthetic_session_1", owner.account.tenantId);
    const response = await fetch(`${app.baseUrl}/app/start?checkout=success&session_id=cs_synthetic_session_1`, { headers: { cookie: owner.cookie, "user-agent": WEB_UA } });
    const html = await response.text();
    expect(html).toContain(`<meta name="meta-pixel-id" content="${PIXEL}">`);
    const subscribe = /<meta name="meta-pixel-subscribe" content="([^"]+)">/.exec(html)?.[1];
    expect(JSON.parse(subscribe!.replace(/&quot;/g, "\""))).toEqual({ value: 49, currency: "USD", eventId: metaEventId(owner.account.tenantId) });
    expect(response.headers.get("content-security-policy")).toContain("https://connect.facebook.net");
  });

  it("loads nothing and stores nothing under Global Privacy Control (header or the page's own signal)", async () => {
    const app = await start();
    for (const path of ["/", "/signup"]) {
      const html = await (await fetch(`${app.baseUrl}${path}`, { headers: { "user-agent": WEB_UA, "sec-gpc": "1" } })).text();
      expect(html).not.toContain("meta-pixel");
    }
    const byHeader = await app.signup({ "sec-gpc": "1", cookie: `_fbp=${FBP}` }, "gpc-header@example.test");
    const byPage = await app.signup({ cookie: `_fbp=${FBP}` }, "gpc-page@example.test", { gpc: "1" });
    for (const owner of [byHeader, byPage]) {
      expect(await app.store.getIntegrationSecret(owner.account.tenantId, "meta", "signup_attribution")).toBeNull();
      await app.paid(owner.account.tenantId);
      app.sessions.set("cs_synthetic_session_9", owner.account.tenantId);
      const html = await (await fetch(`${app.baseUrl}/app/start?checkout=success&session_id=cs_synthetic_session_9`, { headers: { cookie: owner.cookie, "user-agent": WEB_UA } })).text();
      expect(html).not.toContain("meta-pixel");
      expect((await app.webhook(app.completed(owner.account.tenantId, `evt_${owner.account.id}`, "cs_synthetic_session_9"))).status).toBe(200);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.sent).toHaveLength(0);
    // A GPC browser landing from an ad is not given a click cookie either.
    const landing = await fetch(`${app.baseUrl}/?fbclid=SyntheticClick123`, { headers: { "user-agent": WEB_UA, "sec-gpc": "1" } });
    expect(landing.headers.get("set-cookie") ?? "").not.toContain("_fbc");
  });

  it("never in the iPhone app: no pixel in its web view, none on its success page, and no server event", async () => {
    const app = await start();
    for (const path of ["/", "/signup"]) {
      const html = await (await fetch(`${app.baseUrl}${path}`, { headers: { "user-agent": APP_UA } })).text();
      expect(html).not.toContain("meta-pixel");
    }
    const owner = await app.signup({ "user-agent": APP_UA, cookie: `_fbp=${FBP}; _fbc=${FBC}` });
    const saved = JSON.parse((await app.store.getIntegrationSecret(owner.account.tenantId, "meta", "signup_attribution"))!) as Record<string, unknown>;
    expect(saved.origin).toBe("app");
    expect(saved.fbp).toBeUndefined();
    expect(saved.fbc).toBeUndefined();
    await app.paid(owner.account.tenantId);
    // Signed in on the web later and paid there: still an app sign-up, so nothing.
    app.sessions.set("cs_synthetic_session_1", owner.account.tenantId);
    const html = await (await fetch(`${app.baseUrl}/app/start?checkout=success&session_id=cs_synthetic_session_1`, { headers: { cookie: owner.cookie, "user-agent": WEB_UA } })).text();
    expect(html).not.toContain("meta-pixel");
    expect((await app.webhook(app.completed(owner.account.tenantId))).status).toBe(200);
    // A web sign-up that paid through the app's Safari handoff: nothing either.
    const web = await app.signup({ cookie: `_fbp=${FBP}` }, "web-then-app@example.test");
    await app.paid(web.account.tenantId);
    expect((await app.webhook(app.completed(web.account.tenantId, "evt_synthetic_handoff", "cs_synthetic_session_2", { success_url: "https://callotto.example/handoff/done?kind=checkout&status=success&state=abc&session_id={CHECKOUT_SESSION_ID}" }))).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.sent).toHaveLength(0);
  });

  it("sends one Subscribe to the Conversions API with hashed email (no phone) and the browser's event_id, once across retries", async () => {
    const app = await start();
    const owner = await app.signup({ cookie: `_fbp=${FBP}; _fbc=${FBC}`, "x-real-ip": "203.0.113.7" });
    await app.paid(owner.account.tenantId);
    expect((await app.webhook(app.completed(owner.account.tenantId))).status).toBe(200);
    await vi.waitFor(() => expect(app.sent).toHaveLength(1));
    const [request] = app.sent;
    expect(request!.url).toMatch(new RegExp(`^https://graph\\.facebook\\.com/v\\d+\\.\\d+/${PIXEL}/events$`));
    expect(request!.body.access_token).toBe(TOKEN);
    const [event] = request!.body.data as Array<Record<string, any>>;
    expect(event).toMatchObject({
      event_name: "Subscribe",
      event_id: metaEventId(owner.account.tenantId),
      action_source: "website",
      event_source_url: "https://callotto.example/signup",
      custom_data: { value: 49, currency: "USD" },
    });
    expect(typeof event!.event_time).toBe("number");
    expect(event!.user_data).toEqual({
      em: [sha("owner@example.test")],
      external_id: [sha(owner.account.tenantId)],
      fbp: FBP,
      fbc: FBC,
      client_ip_address: "203.0.113.7",
      client_user_agent: WEB_UA,
    });
    // Stripe retries the same event, and a second completed checkout for the shop: still one conversion.
    expect((await app.webhook(app.completed(owner.account.tenantId))).status).toBe(200);
    expect((await app.webhook(app.completed(owner.account.tenantId, "evt_synthetic_2", "cs_synthetic_session_3"))).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.sent).toHaveLength(1);
  });

  it("keeps the click id from an ad's landing link in the page, never from the server", async () => {
    const app = await start();
    const landing = await fetch(`${app.baseUrl}/?fbclid=SyntheticClick123`, { headers: { "user-agent": WEB_UA } });
    // The server sets no cookie: a GPC check that only the page can make must come first (meta-pixel.js).
    expect(landing.headers.get("set-cookie") ?? "").not.toContain("_fbc");
    const script = await (await fetch(`${app.baseUrl}/assets/meta-pixel.js`)).text();
    expect(script.indexOf("globalPrivacyControl")).toBeLessThan(script.indexOf("fbclid"));
    const fbc = "fb.1.1764856800000.SyntheticClick123";
    const owner = await app.signup({ cookie: `_fbc=${fbc}` });
    const saved = JSON.parse((await app.store.getIntegrationSecret(owner.account.tenantId, "meta", "signup_attribution"))!) as Record<string, unknown>;
    expect(saved).toMatchObject({ origin: "web", fbc });
  });

  it("queues the Subscribe again when Stripe retries an event whose first delivery saved nothing", async () => {
    const app = await start();
    const owner = await app.signup({ cookie: `_fbp=${FBP}` });
    // Not paying yet when the checkout event first lands (its subscription event is still on the way): nothing queued.
    expect((await app.webhook(app.completed(owner.account.tenantId))).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.sent).toHaveLength(0);
    await app.paid(owner.account.tenantId);
    expect((await app.webhook(app.completed(owner.account.tenantId))).status).toBe(200);
    await vi.waitFor(() => expect(app.sent).toHaveLength(1));
  });

  it("sends nothing without a Conversions API token", async () => {
    const app = await start({ META_CAPI_TOKEN: "" });
    const owner = await app.signup({ cookie: `_fbp=${FBP}` });
    await app.paid(owner.account.tenantId);
    expect((await app.webhook(app.completed(owner.account.tenantId))).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.sent).toHaveLength(0);
  });

  it("still answers Stripe 200 when Meta fails, keeps the event, and sends it on the shop's next Stripe event", async () => {
    const app = await start({}, { metaFails: true });
    const owner = await app.signup({ cookie: `_fbp=${FBP}` });
    await app.paid(owner.account.tenantId);
    expect((await app.webhook(app.completed(owner.account.tenantId))).status).toBe(200);
    await vi.waitFor(async () => {
      expect(app.sent).toHaveLength(2);
      expect(JSON.parse((await app.store.getIntegrationSecret(owner.account.tenantId, "meta", "subscribe_pending"))!)).toMatchObject({ tries: 1 });
    }, { timeout: 5_000 });
    expect(await app.store.getIntegrationSecret(owner.account.tenantId, "meta", "subscribe_sent_at")).toBeNull();
    // Meta is back; Stripe retries the same event: the waiting Subscribe goes, the same one, and is marked sent.
    app.meta.failing = false;
    expect((await app.webhook(app.completed(owner.account.tenantId))).status).toBe(200);
    await vi.waitFor(async () => expect(await app.store.getIntegrationSecret(owner.account.tenantId, "meta", "subscribe_sent_at")).not.toBeNull());
    expect(app.sent).toHaveLength(3);
    expect(app.sent[2]!.body).toEqual(app.sent[0]!.body);
    expect(await app.store.getIntegrationSecret(owner.account.tenantId, "meta", "subscribe_pending")).toBeNull();
  });

  it("names Meta on the privacy page and says how Global Privacy Control opts out", async () => {
    const app = await start();
    const html = await (await fetch(`${app.baseUrl}/privacy`)).text();
    expect(html).toContain("<strong>Meta</strong>: the Meta Pixel and Conversions API, to measure which ads lead to sign-ups");
    expect(html).toMatch(/Global Privacy Control/);
  });

  it("tries again when Meta is down, and counts the shop as sent only once Meta took it", async () => {
    const app = await start({}, { metaFailsFirst: true });
    const owner = await app.signup({ cookie: `_fbp=${FBP}` });
    await app.paid(owner.account.tenantId);
    expect((await app.webhook(app.completed(owner.account.tenantId))).status).toBe(200);
    await vi.waitFor(() => expect(app.sent).toHaveLength(2), { timeout: 5_000 });
    expect(app.sent[1]!.body).toEqual(app.sent[0]!.body);
    await vi.waitFor(async () => expect(await app.store.getIntegrationSecret(owner.account.tenantId, "meta", "subscribe_sent_at")).not.toBeNull());
    expect((await app.webhook(app.completed(owner.account.tenantId, "evt_synthetic_2", "cs_synthetic_session_3"))).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.sent).toHaveLength(2);
  });

  it("fires the browser Subscribe once per shop: a later checkout's success page after the server event adds none", async () => {
    const app = await start();
    const owner = await app.signup({ cookie: `_fbp=${FBP}` });
    await app.paid(owner.account.tenantId);
    app.sessions.set("cs_synthetic_session_7", owner.account.tenantId);
    await app.store.saveIntegrationSecret(owner.account.tenantId, "meta", "subscribe_sent_at", "2026-11-01T00:00:00.000Z");
    const html = await (await fetch(`${app.baseUrl}/app/start?checkout=success&session_id=cs_synthetic_session_7`, { headers: { cookie: owner.cookie, "user-agent": WEB_UA } })).text();
    expect(html).not.toContain("meta-pixel");
  });

  it("an unpaid invoice for the shop (shop named on its subscription) also sends a Subscribe still waiting", async () => {
    const app = await start({}, { metaFails: true });
    const owner = await app.signup({ cookie: `_fbp=${FBP}` });
    await app.paid(owner.account.tenantId);
    expect((await app.webhook(app.completed(owner.account.tenantId))).status).toBe(200);
    await vi.waitFor(() => expect(app.sent).toHaveLength(2), { timeout: 5_000 });
    await vi.waitFor(async () => expect(JSON.parse((await app.store.getIntegrationSecret(owner.account.tenantId, "meta", "subscribe_pending"))!)).toMatchObject({ tries: 1 }));
    app.meta.failing = false;
    const invoice = { id: "evt_synthetic_invoice", type: "invoice.created", created: 1_764_856_900, data: { object: { id: "in_synthetic", object: "invoice", amount_paid: 0, status: "draft", parent: { subscription_details: { subscription: "sub_synthetic", metadata: { tenant_id: owner.account.tenantId } } } } } };
    expect((await app.webhook(invoice)).status).toBe(200);
    await vi.waitFor(async () => expect(await app.store.getIntegrationSecret(owner.account.tenantId, "meta", "subscribe_sent_at")).not.toBeNull());
  });
});
