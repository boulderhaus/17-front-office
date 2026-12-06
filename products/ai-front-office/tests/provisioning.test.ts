import { createServer, type Server } from "node:http";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { forwardingInstructions, NumberUnavailableError, TelnyxProvisioner } from "../src/adapters/telnyx-provisioning.js";
import { loadEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";
import { dialsBackToOtto } from "../src/application/forwarding-loop.js";
import { claimDailyAllowanceAt, returnDailyAllowanceAt } from "../src/application/daily-allowance.js";

type Call = { url: string; method: string; body: Record<string, unknown> | null; key: string | undefined };

/** A fake Telnyx that sells numbers, creates assistants and routes numbers, recording every request. */
function fakeTelnyx(options: { available?: Record<string, string[]>; orderStatuses?: string[]; failAssistantCreate?: boolean | undefined; failConnect?: boolean | undefined; carriers?: Record<string, { name: string; type: string }> | undefined; failTexmlApp?: "always" | "once" | "ignored" | undefined; onAssistantCreate?: (() => Promise<void>) | undefined } = {}) {
  const calls: Call[] = [];
  const orders = [...(options.orderStatuses ?? ["pending", "success"])];
  const owned = new Map<string, { id: string; connection_id: string | null; screening?: string }>();
  /** Each assistant's own TeXML app, as Telnyx creates it: no status callback until someone sets one. */
  const texmlApps = new Map<string, Record<string, unknown>>();
  let texmlFailures = 0;
  /** Flip on to make Telnyx refuse to place our forwarding-check call. */
  const checkCall: { fail: false | "http" | "server" | "network" } = { fail: false };
  let assistants = 0;
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
    calls.push({ url, method, body, key: (init?.headers as Record<string, string> | undefined)?.["idempotency-key"] });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    if (url.endsWith("/ai/assistants/template-assistant") && method === "GET") return json({ data: { id: "template-assistant", model: "synthetic/model", voice_settings: { voice: "synthetic-voice" } } });
    if (url.endsWith("/ai/assistants") && method === "POST") {
      if (options.failAssistantCreate) return json({ errors: [{ detail: "down" }] }, 503);
      await options.onAssistantCreate?.();
      assistants += 1;
      return json({ data: { id: `assistant-${assistants}` } });
    }
    const assistant = /\/ai\/assistants\/(assistant-\d+)$/.exec(url);
    if (assistant && method === "GET") return json({ data: { id: assistant[1], telephony_settings: { default_texml_app_id: `texml-${assistant[1]}` } } });
    if (assistant && method === "POST") return json({ data: { id: assistant[1] } });
    const texml = /\/texml_applications\/(texml-assistant-\d+)$/.exec(url);
    if (texml) {
      const app = texmlApps.get(texml[1]!) ?? { id: texml[1], friendly_name: `ai-assistant-${texml[1]}`, voice_url: "https://api.telnyx.com/v2/texml/ai_assistant", status_callback: null, status_callback_method: "post", call_cost_in_webhooks: false };
      texmlApps.set(texml[1]!, app);
      if (method === "PATCH") {
        texmlFailures += 1;
        if (options.failTexmlApp === "always" || (options.failTexmlApp === "once" && texmlFailures === 1)) return json({ errors: [{ detail: "Telnyx internal TeXML detail" }] }, 503);
        // "ignored": Telnyx answers 200 but keeps the old settings.
        if (options.failTexmlApp !== "ignored") Object.assign(app, body);
      }
      return json({ data: app });
    }
    if (url.includes("/available_phone_numbers?")) {
      const params = new URL(url).searchParams;
      const key = params.get("filter[national_destination_code]") ?? params.get("filter[administrative_area]") ?? "any";
      return json({ data: (options.available?.[key] ?? []).map((phone_number) => ({ phone_number })) });
    }
    if (url.endsWith("/number_orders") && method === "POST") {
      const number = ((body?.phone_numbers as Array<{ phone_number: string }>)[0]!).phone_number;
      owned.set(number, { id: `num-${owned.size + 1}`, connection_id: null });
      return json({ data: { id: `order-${number}`, status: orders.shift() ?? "success" } });
    }
    if (url.includes("/number_orders/")) return json({ data: { status: orders.shift() ?? "success" } });
    if (url.includes("/phone_numbers?")) {
      const number = new URL(url).searchParams.get("filter[phone_number]")!;
      const record = owned.get(number);
      return json({ data: record ? [{ id: record.id, phone_number: number, connection_id: record.connection_id }] : [] });
    }
    const voice = /\/phone_numbers\/(num-\d+)\/voice$/.exec(url);
    if (voice) {
      const entry = [...owned.values()].find((value) => value.id === voice[1])!;
      if (method === "PATCH") entry.screening = String(body?.inbound_call_screening);
      return json({ data: { id: voice[1], inbound_call_screening: entry.screening ?? "disabled" } });
    }
    const patch = /\/phone_numbers\/(num-\d+)$/.exec(url);
    if (patch && method === "PATCH") {
      if (options.failConnect) return json({ errors: [{ detail: "Telnyx internal routing detail" }] }, 500);
      const entry = [...owned.values()].find((value) => value.id === patch[1])!;
      entry.connection_id = (body?.connection_id as string | null) ?? null;
      return json({ data: { connection_id: entry.connection_id } });
    }
    if (url.includes("/number_lookup/")) {
      const number = decodeURIComponent(/number_lookup\/([^?]+)/.exec(url)![1]!);
      const carrier = options.carriers?.[number] ?? { name: "Verizon Wireless", type: "mobile" };
      return json({ data: { phone_number: number, carrier: { name: carrier.name, type: carrier.type }, portability: { line_type: carrier.type } } });
    }
    if (url.endsWith("/v2/calls") && method === "POST" && checkCall.fail === "network") throw new TypeError("fetch failed");
    if (url.endsWith("/v2/calls") && method === "POST" && checkCall.fail) return new Response(JSON.stringify({ errors: [{ detail: "refused" }] }), { status: checkCall.fail === "server" ? 502 : 422 });
    if (url.endsWith("/v2/calls") && method === "POST") return json({ data: { call_control_id: "v3:check-call" } });
    if (/\/calls\/[^/]+\/actions\/(hangup|speak|ai_assistant_start)$/.test(url)) return json({ data: { result: "ok" } });
    if (method === "DELETE") return json({ data: {} });
    if (url.endsWith("/10dlc/phone_number_campaigns")) return json({ phoneNumber: body?.phoneNumber, campaignId: body?.campaignId });
    throw new Error(`Unexpected outbound request in test: ${method} ${url}`);
  }) as typeof fetch;
  return { calls, fetcher, owned, texmlApps, checkCall };
}

const noSleep = async () => undefined;

describe("Telnyx self-serve provisioning", () => {
  it("prefers the owner's area code, then the shop's state, and never offers toll-free", async () => {
    const telnyx = fakeTelnyx({ available: { "941": [], FL: ["+18005550100", "+19415550123"] } });
    const provisioner = new TelnyxProvisioner({ apiKey: "k", templateAssistantId: "template-assistant", messagingProfileId: "mp", fetcher: telnyx.fetcher, sleep: noSleep });
    expect(await provisioner.findNumber({ areaCodes: ["941", "941", "123"], state: "FL" })).toBe("+19415550123");
    const searches = telnyx.calls.map((call) => new URL(call.url).searchParams);
    expect(searches[0]!.get("filter[national_destination_code]")).toBe("941");
    expect(searches).toHaveLength(2); // invalid area code "123" and the duplicate are skipped
    expect(searches[1]!.get("filter[administrative_area]")).toBe("FL");
    expect(searches[1]!.getAll("filter[features][]")).toEqual(["voice", "sms"]);
  });

  it("orders with a number-scoped idempotency key, waits for success, and flags a taken number", async () => {
    const telnyx = fakeTelnyx({ orderStatuses: ["pending", "pending", "success"] });
    const provisioner = new TelnyxProvisioner({ apiKey: "k", templateAssistantId: "template-assistant", messagingProfileId: "mp", fetcher: telnyx.fetcher, sleep: noSleep });
    await provisioner.orderNumber({ tenantId: "t1", phoneNumber: "+19415550123" });
    const order = telnyx.calls.find((call) => call.url.endsWith("/number_orders"))!;
    expect(order.key).toBe("front-office-number-t1-19415550123");
    expect(order.body).toMatchObject({ messaging_profile_id: "mp", customer_reference: "front-office:t1" });
    expect(order.body).not.toHaveProperty("connection_id"); // bought paused; activation connects it

    const failing = fakeTelnyx({ orderStatuses: ["failure"] });
    const second = new TelnyxProvisioner({ apiKey: "k", templateAssistantId: "template-assistant", messagingProfileId: "mp", fetcher: failing.fetcher, sleep: noSleep });
    await expect(second.orderNumber({ tenantId: "t1", phoneNumber: "+19415550124" })).rejects.toBeInstanceOf(NumberUnavailableError);

    // Telnyx refusing the order outright (422) also means "pick another number", not "retry this one".
    const refusing = (async () => new Response(JSON.stringify({ errors: [{ detail: "Number not available" }] }), { status: 422 })) as unknown as typeof fetch;
    const third = new TelnyxProvisioner({ apiKey: "k", templateAssistantId: "template-assistant", messagingProfileId: "mp", fetcher: refusing, sleep: noSleep });
    await expect(third.orderNumber({ tenantId: "t1", phoneNumber: "+19415550125" })).rejects.toBeInstanceOf(NumberUnavailableError);
  });

  it("creates the assistant from the template's voice and model with the shop's own prompt", async () => {
    const telnyx = fakeTelnyx();
    const provisioner = new TelnyxProvisioner({ apiKey: "k", templateAssistantId: "template-assistant", messagingProfileId: "mp", fetcher: telnyx.fetcher, sleep: noSleep });
    const id = await provisioner.createAssistant({ tenantId: "t1", businessName: "Gulf Air", assistantUpdate: { instructions: "shop prompt", promote_to_main: true } });
    expect(id).toBe("assistant-1");
    const create = telnyx.calls.find((call) => call.url.endsWith("/ai/assistants") && call.method === "POST")!;
    expect(create.key).toBe("front-office-assistant-t1");
    expect(create.body).toMatchObject({ name: "Call Otto · Gulf Air", instructions: "shop prompt", model: "synthetic/model", voice_settings: { voice: "synthetic-voice" } });
    expect(create.body).not.toHaveProperty("promote_to_main");
  });

  it("gives carrier codes that forward only missed calls unless the owner wants every call", () => {
    const missed = forwardingInstructions("+19415550123", "overflow");
    expect(missed[0]).toMatchObject({ on: "*719415550123", off: "*73" });
    expect(missed[1]).toMatchObject({ on: "**61*19415550123#", off: "##61#" });
    expect(forwardingInstructions("+19415550123", "always")[0]!.on).toBe("*729415550123");
  });
});

describe("owner one-tap go-live", () => {
  let server: Server | null = null;
  afterEach(async () => { if (server) await new Promise<void>((resolve) => server!.close(() => resolve())); server = null; });

  async function shop(options: { live?: boolean; failAssistantCreate?: boolean | undefined; failConnect?: boolean | undefined; failTexmlApp?: "always" | "once" | "ignored" | undefined; env?: Record<string, string>; carriers?: Record<string, { name: string; type: string }> | undefined; onAssistantCreate?: (() => Promise<void>) | undefined } = {}) {
    const telnyx = fakeTelnyx({ available: { "941": ["+19415550123", "+19415550124"] }, failAssistantCreate: options.failAssistantCreate, failConnect: options.failConnect, failTexmlApp: options.failTexmlApp, carriers: options.carriers, onAssistantCreate: options.onAssistantCreate });
    const logs: Array<Record<string, unknown>> = [];
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig());
    const clock = { at: new Date("2026-11-23T15:00:00Z"), now() { return this.at; } };
    const keys = generateKeyPairSync("ed25519");
    const rawPublicKey = (keys.publicKey.export({ type: "spki", format: "der" }) as Buffer).subarray(-32).toString("base64");
    const env = loadEnvironment({
      NODE_ENV: "production", DEMO_MODE: "false", PROVIDER_TEST_MODE: options.live === false ? "true" : "false",
      PUBLIC_BASE_URL: "https://front-office.example", ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz",
      SESSION_SIGNING_KEY: "session-signing-key-abcdefghijklmnopqrstuvwxyz",
      DATABASE_URL: "postgresql://synthetic", DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
      TELNYX_API_KEY: "KEY_synthetic", TELNYX_PUBLIC_KEY: rawPublicKey, TELNYX_FROM_NUMBER: "+15555550199",
      TELNYX_MESSAGING_PROFILE_ID: "00000000-0000-4000-8000-000000000001", TELNYX_ASSISTANT_ID: "template-assistant",
      TELNYX_CAMPAIGN_ID: "campaign-synthetic", TELNYX_MESSAGING_APPROVED: "true", LIVE_PROVIDER_PROOF_AT: "2026-11-01T00:00:00Z",
      STRIPE_SECRET_KEY: "sk_test_synthetic_abcdefghijklmnopqrstuvwxyz", STRIPE_PRICE_ID: "price_synthetic", STRIPE_WEBHOOK_SECRET: "whsec_synthetic_abcdefghijklmnopqrstuvwxyz",
      GOOGLE_CLIENT_ID: "synthetic", GOOGLE_CLIENT_SECRET: "synthetic",
      OWNER_DESTINATIONS_JSON: "{\"owner-primary\":\"+15555550100\"}",
      ...options.env,
    });
    const handler = createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock, integrations: {}, logger: (entry) => { logs.push(entry); }, fetcher: telnyx.fetcher });
    server = createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const signup = await fetch(`${baseUrl}/signup`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ businessName: "Gulf Air", email: "owner@synthetic.example", password: "synthetic-password-42", consent: "yes", phone: "9415550199", ownerSmsConsent: "yes" }) });
    const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;
    const account = (await store.getOwnerAccountByEmail("owner@synthetic.example"))!;
    const config = await store.getConfig(account.tenantId);
    await store.saveConfig({ ...config, serviceAreaTerms: ["Sarasota FL"], ownerNotificationRefs: ["owner-primary"] });
    await store.saveIntegrationSecret(account.tenantId, "google", "refresh_token", "synthetic-refresh");
    const stamp = "2026-11-23T14:00:00.000Z";
    await store.saveSubscription({ tenantId: account.tenantId, providerCustomerId: "cus_1", providerSubscriptionId: "sub_1", status: "active", currentPeriodEnd: null, providerEventCreatedAt: stamp, createdAt: stamp, updatedAt: stamp });
    const page = await (await fetch(`${baseUrl}/app`, { headers: { cookie } })).text();
    const csrf = /action="\/app\/line\/go-live"><input type="hidden" name="csrf" value="([^"]+)"/.exec(page)?.[1];
    const goLive = () => fetch(`${baseUrl}/app/line/go-live`, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: csrf ?? "" }) });
    return { baseUrl, cookie, csrf, goLive, store, account, telnyx, privateKey: keys.privateKey, clock, handler, env, logs };
  }

  // Walk 3 (2026-11-26): every real shop call ended with no transcript, summary, usage or callback task, because
  // only the demo assistant's TeXML app was ever told where to post the end-of-call callback.
  it("points the shop assistant's own TeXML app at our end-of-call webhook before the number is connected", async () => {
    const { goLive, telnyx } = await shop();
    expect((await goLive()).headers.get("location")).toBe("/app?line=live");
    expect(telnyx.texmlApps.get("texml-assistant-1")).toMatchObject({
      status_callback: "https://front-office.example/webhooks/telnyx", status_callback_method: "post", call_cost_in_webhooks: true,
      // Telnyx requires these on update: the app keeps its own.
      friendly_name: "ai-assistant-texml-assistant-1", voice_url: "https://api.telnyx.com/v2/texml/ai_assistant",
    });
    const order = telnyx.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`);
    const callbackSet = order.indexOf("PATCH /v2/texml_applications/texml-assistant-1");
    const connected = telnyx.calls.findIndex((call) => call.method === "PATCH" && /\/phone_numbers\/num-1$/.test(call.url) && call.body?.connection_id === "texml-assistant-1");
    expect(callbackSet).toBeGreaterThan(-1);
    expect(connected).toBeGreaterThan(callbackSet);

    // A second go-live reads the app and writes nothing.
    const writes = () => telnyx.calls.filter((call) => call.method === "PATCH" && call.url.includes("/texml_applications/")).length;
    const before = writes();
    await goLive();
    expect(writes()).toBe(before);
  });

  it("retries a Telnyx hiccup while setting the end-of-call callback", async () => {
    const { goLive, telnyx } = await shop({ failTexmlApp: "once" });
    expect((await goLive()).headers.get("location")).toBe("/app?line=live");
    expect(telnyx.texmlApps.get("texml-assistant-1")!.status_callback).toBe("https://front-office.example/webhooks/telnyx");
  });

  it.each(["always", "ignored"] as const)("never turns a line on when the end-of-call callback can't be set (Telnyx %s)", async (failTexmlApp) => {
    const { goLive, store, account, telnyx, logs, baseUrl, cookie } = await shop({ failTexmlApp });
    const response = await goLive();
    expect(response.headers.get("location")).not.toBe("/app?line=live");
    expect((await store.getOwnerAccountById(account.id))!.status).toBe("pending_activation");
    expect((await store.getConfig(account.tenantId)).paused).toBe(true);
    // The number was bought but never connected to the assistant: no caller reaches an Otto that can save nothing.
    expect(telnyx.owned.get("+19415550123")!.connection_id).toBeNull();
    expect(logs.find((entry) => entry.event === "go_live_call_end_callback_failed")).toMatchObject({ level: "error", tenantId: account.tenantId });
    // The owner sees a plain retry line, never Telnyx's own error text.
    const page = await (await fetch(`${baseUrl}/app`, { headers: { cookie } })).text();
    expect(page).not.toContain("Telnyx internal TeXML detail");
  });

  it("a 'Ring my phone first' tap while the line is turning on sticks (go-live never writes back its old copy)", async () => {
    // The walk: right after paying, the owner tapped Ring my phone first while go-live was still buying the number;
    // go-live then saved the settings it had read before, and the radio snapped back to every call.
    let picked: Response | null = null;
    let made: Awaited<ReturnType<typeof shop>> | null = null;
    made = await shop({
      onAssistantCreate: async () => {
        const csrf = ((await (await fetch(`${made!.baseUrl}/api/app/dashboard`, { headers: { cookie: made!.cookie } })).json()) as { csrf: string }).csrf;
        picked = await fetch(`${made!.baseUrl}/api/app/line/mode`, { method: "POST", headers: { cookie: made!.cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ mode: "overflow" }) });
      },
    });
    const csrf = ((await (await fetch(`${made.baseUrl}/api/app/dashboard`, { headers: { cookie: made.cookie } })).json()) as { csrf: string }).csrf;
    const live = await fetch(`${made.baseUrl}/api/app/line/go-live`, { method: "POST", headers: { cookie: made.cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: "{}" });
    expect(live.status).toBe(200);
    expect(picked!.status).toBe(200);
    const config = await made.store.getConfig(made.account.tenantId);
    expect(config.operationMode).toBe("overflow");
    expect(config.paused).toBe(false);
    expect(((await live.json()) as { line: { mode: string } }).line.mode).toBe("overflow");
  });

  it("buys a local number, creates and routes the shop's assistant, and shows forwarding codes", async () => {
    const { baseUrl, cookie, csrf, goLive, store, account, telnyx } = await shop();
    expect(csrf).toBeTruthy();
    const response = await goLive();
    expect(response.headers.get("location")).toBe("/app?line=live");
    expect((await store.getOwnerAccountById(account.id))!.status).toBe("active");
    expect(await store.getIntegrationSecret(account.tenantId, "telnyx", "inbound_number")).toBe("+19415550123");
    expect((await store.getProviderRoute("telnyx", "assistant-1"))?.tenantId).toBe(account.tenantId);
    expect(telnyx.owned.get("+19415550123")!.connection_id).toBe("texml-assistant-1");
    expect(telnyx.calls.some((call) => call.url.endsWith("/10dlc/phone_number_campaigns") && call.body?.phoneNumber === "+19415550123")).toBe(true);
    // Carrier screening flags spam by default (never drops a possible emergency caller).
    const screening = telnyx.calls.find((call) => call.method === "PATCH" && call.url.endsWith("/phone_numbers/num-1/voice"));
    expect(screening?.body).toEqual({ inbound_call_screening: "flag_calls" });
    // The six-minute cap ships with every new shop assistant, not only via the prompt.
    const created = telnyx.calls.find((call) => call.method === "POST" && call.url.endsWith("/ai/assistants"));
    expect((created?.body?.telephony_settings as { time_limit_secs?: number } | undefined)?.time_limit_secs).toBe(420);
    const dashboard = await (await fetch(`${baseUrl}/app`, { headers: { cookie } })).text();
    expect(dashboard).toContain("(941) 555-0123");
    // New shops start on "Otto answers every call".
    expect(dashboard).toContain("*729415550123");

    // A second tap never buys another number or assistant.
    const purchases = () => telnyx.calls.filter((call) => call.method === "POST" && (call.url.endsWith("/number_orders") || call.url.endsWith("/ai/assistants"))).length;
    const before = purchases();
    await goLive();
    expect(purchases()).toBe(before);
  });

  it("gives the number and assistant back to Telnyx when the shop deletes its account", async () => {
    const { baseUrl, cookie, goLive, store, account, telnyx } = await shop();
    await goLive();
    const stamp = "2026-11-23T14:30:00.000Z";
    await store.saveSubscription({ tenantId: account.tenantId, providerCustomerId: "cus_1", providerSubscriptionId: "sub_1", status: "canceled", currentPeriodEnd: null, providerEventCreatedAt: stamp, createdAt: stamp, updatedAt: stamp });
    const settings = await (await fetch(`${baseUrl}/app/settings`, { headers: { cookie } })).text();
    const csrf = /action="\/app\/account\/delete"><input type="hidden" name="csrf" value="([^"]+)"/.exec(settings)![1]!;
    const deleted = await fetch(`${baseUrl}/app/account/delete`, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, confirm: "DELETE", password: "synthetic-password-42" }) });
    expect(deleted.headers.get("location")).toBe("/?deleted=1");
    const deletes = telnyx.calls.filter((call) => call.method === "DELETE").map((call) => new URL(call.url).pathname);
    expect(deletes).toEqual(["/v2/10dlc/phone_number_campaigns/%2B19415550123", "/v2/phone_numbers/num-1", "/v2/ai/assistants/assistant-1"]);
  });

  it("reuses an assistant created before a failure instead of creating a second one", async () => {
    const { goLive, store, account, telnyx } = await shop();
    await store.saveIntegrationSecret(account.tenantId, "telnyx", "provisioned_assistant_id", "assistant-7");
    expect((await goLive()).headers.get("location")).toBe("/app?line=live");
    expect(telnyx.calls.some((call) => call.url.endsWith("/ai/assistants") && call.method === "POST")).toBe(false);
    expect((await store.getProviderRoute("telnyx", "assistant-7"))?.tenantId).toBe(account.tenantId);
  });

  it("rejects spam at the carrier only when CALL_SCREENING_MODE=reject opts in", async () => {
    const { goLive, telnyx } = await shop({ env: { CALL_SCREENING_MODE: "reject" } });
    expect((await goLive()).headers.get("location")).toBe("/app?line=live");
    const screening = telnyx.calls.find((call) => call.method === "PATCH" && call.url.endsWith("/phone_numbers/num-1/voice"));
    expect(screening?.body).toEqual({ inbound_call_screening: "reject_calls" });
  });

  it("goes live on voice before texting is approved, and answers customer calls", async () => {
    const { baseUrl, goLive, store, account, privateKey, clock } = await shop({ env: { TELNYX_MESSAGING_APPROVED: "false" } });
    expect((await goLive()).headers.get("location")).toBe("/app?line=live");
    expect((await store.getOwnerAccountById(account.id))!.status).toBe("active");
    const init = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id: "evt-voice-only", occurred_at: clock.now().toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+19415550123", telnyx_end_user_target: "+19415550110", call_control_id: "v3:voice-only", assistant_id: "assistant-1" } } });
    const reply = await fetch(`${baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(init, privateKey, clock.now()), body: init });
    expect(reply.status).toBe(200);
    expect(((await reply.json()) as { dynamic_variables: { call_access: string } }).dynamic_variables.call_access).toBe("allowed");
  });

  it("turns a waiting paid shop on by itself and tells the owner the line is live, once", async () => {
    const { store, account, handler } = await shop({ env: { TELNYX_MESSAGING_APPROVED: "false", RESEND_API_KEY: "re_synthetic", RESEND_FROM_EMAIL: "alerts@front-office.example" } });
    expect((await store.getOwnerAccountById(account.id))!.status).toBe("pending_activation");
    expect(await handler.runActivationJobs()).toMatchObject({ activated: 1 });
    expect((await store.getOwnerAccountById(account.id))!.status).toBe("active");
    const notices = () => [...store.notifications.values()].filter((item) => item.idempotencyKey.startsWith(`line-live:${account.tenantId}:`));
    const email = notices().find((item) => item.channel === "email")!;
    expect(email.destinationRef).toBe("email:owner@synthetic.example");
    expect(email.body).toContain("Subject: Your Otto line for Gulf Air is ready");
    expect(email.body).toContain("Otto now answers calls to (941) 555-0123 for Gulf Air.");
    const sms = notices().find((item) => item.channel === "sms")!.body;
    expect(sms).toMatch(/^Otto: Your Otto line is ready\n\nGulf Air is set up\.\n\nFinish forwarding: https?:\/\/\S+\/app\/start\?step=forward$/);
    expect(sms).not.toMatch(/\d{3}[\s.-]\d{4}|\(\d{3}\)/);
    await handler.runActivationJobs();
    expect(notices()).toHaveLength(2);
  });

  it("keeps scanning when one shop's data breaks the activation job", async () => {
    const { store, account, handler } = await shop();
    const list = store.listTenantIds.bind(store);
    const lookup = store.getOwnerAccountByTenant.bind(store);
    store.listTenantIds = async () => ["broken-shop", ...await list()];
    store.getOwnerAccountByTenant = async (tenantId: string) => { if (tenantId === "broken-shop") throw new Error("bad row"); return lookup(tenantId); };
    expect(await handler.runActivationJobs()).toMatchObject({ activated: 1 });
    expect((await store.getOwnerAccountById(account.id))!.status).toBe("active");
  });

  it("sends the opt-in confirmation once to owners who opted in before texting was approved", async () => {
    const before = await shop({ env: { TELNYX_MESSAGING_APPROVED: "false" } });
    const confirmations = (store: typeof before.store) => [...store.notifications.values()].filter((item) => item.idempotencyKey.startsWith("owner-optin:"));
    expect(confirmations(before.store)).toHaveLength(0);
    expect((await before.handler.runActivationJobs()).optInConfirmations).toBe(0);
    // Same shop data, server restarted with texting approved.
    const approved = createRequestHandler({ env: { ...before.env, TELNYX_MESSAGING_APPROVED: true }, store: before.store, calendar: new InMemoryCalendar(), clock: before.clock, integrations: {}, logger: () => undefined, fetcher: before.telnyx.fetcher });
    expect((await approved.runActivationJobs()).optInConfirmations).toBe(1);
    expect((await approved.runActivationJobs()).optInConfirmations).toBe(0);
    expect(confirmations(before.store).map((item) => item.idempotencyKey)).toEqual([`owner-optin:${before.account.tenantId}:approved`]);
  });

  it("keeps the line off and explains why while carrier approval is pending", async () => {
    const { goLive, store, account, telnyx } = await shop({ live: false });
    const location = (await goLive()).headers.get("location")!;
    expect(location).toContain("/app?line_error=");
    expect(decodeURIComponent(location)).toContain("waiting on carrier approval");
    expect(telnyx.calls.some((call) => call.url.includes("/number_orders"))).toBe(false);
    expect((await store.getOwnerAccountById(account.id))!.status).not.toBe("active");
  });

  it("turns the line on from the React app's JSON API and returns the number with forwarding codes", async () => {
    const { baseUrl, cookie, store, account } = await shop();
    const before = await (await fetch(`${baseUrl}/api/app/dashboard`, { headers: { cookie } })).json() as { csrf: string; line: { number: string | null } };
    expect(before.line.number).toBeNull();
    // No CSRF header: refused, nothing bought.
    const forged = await fetch(`${baseUrl}/api/app/line/go-live`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" });
    expect(forged.status).toBe(403);
    expect(await store.getIntegrationSecret(account.tenantId, "telnyx", "inbound_number")).toBeNull();
    const response = await fetch(`${baseUrl}/api/app/line/go-live`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": before.csrf }, body: "{}" });
    expect(response.status).toBe(200);
    const after = await response.json() as { viewer: { status: string }; line: { number: string; forwarding: Array<{ on: string }> } };
    expect(after.viewer.status).toBe("active");
    expect(after.line.number).toBe("+19415550123");
    expect(after.line.forwarding.map((row) => row.on)).toContain("*729415550123");
  });

  it("answers the React app with a 409 and a plain reason while carrier approval is pending", async () => {
    const { baseUrl, cookie, telnyx } = await shop({ live: false });
    const { csrf } = await (await fetch(`${baseUrl}/api/app/dashboard`, { headers: { cookie } })).json() as { csrf: string };
    const response = await fetch(`${baseUrl}/api/app/line/go-live`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: "{}" });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toContain("waiting on carrier approval");
    expect(telnyx.calls.some((call) => call.url.includes("/number_orders"))).toBe(false);
  });

  it("never shows the owner the phone company's name or raw error when connecting the line fails", async () => {
    const { baseUrl, cookie, goLive } = await shop({ failConnect: true });
    const location = decodeURIComponent((await goLive()).headers.get("location")!);
    expect(location).toContain("couldn’t connect your Call Otto number");
    expect(location).not.toMatch(/telnyx/i);
    const { csrf } = await (await fetch(`${baseUrl}/api/app/dashboard`, { headers: { cookie } })).json() as { csrf: string };
    const activation = await (await fetch(`${baseUrl}/api/app/onboarding/activate`, { method: "POST", headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: "{}" })).json() as { activation: { status: string; message: string } };
    expect(activation.activation.status).toBe("failed");
    expect(activation.activation.message).not.toMatch(/telnyx/i);
  });

  it("shows a retry message when Telnyx is down and buys nothing", async () => {
    const { goLive, telnyx } = await shop({ failAssistantCreate: true });
    const location = decodeURIComponent((await goLive()).headers.get("location")!);
    expect(location).toContain("couldn't set up your Call Otto number");
    expect(telnyx.calls.some((call) => call.url.includes("/number_orders"))).toBe(false);
  });

  describe("call forwarding a 60-year-old can do", () => {
    /** A live shop. New shops start on "Otto answers every call"; ringFirst taps "Ring my phone first" like an owner would. */
    async function liveShop(options: Parameters<typeof shop>[0] & { ringFirst?: boolean } = {}) {
      const made = await shop(options);
      const api = async (path: string, body: unknown = {}, csrf?: string) => {
        const token = csrf ?? ((await (await fetch(`${made.baseUrl}/api/app/dashboard`, { headers: { cookie: made.cookie } })).json()) as { csrf: string }).csrf;
        return fetch(`${made.baseUrl}${path}`, { method: "POST", headers: { cookie: made.cookie, "content-type": "application/json", "x-csrf-token": token }, body: JSON.stringify(body) });
      };
      const dashboard = async () => (await (await fetch(`${made.baseUrl}/api/app/dashboard`, { headers: { cookie: made.cookie } })).json()) as {
        line: { business: { number: string | null; carrier: { family: string; name: string | null } | null; plan: { on: string | null; off: string | null; dialLink: string | null } | null }; confirmedAt: string | null; check: { status: string; method: string | null; answeredAfterSec: number | null; callerId: string | null }; helpRequestedAt: string | null };
      };
      expect((await api("/api/app/line/go-live")).status).toBe(200);
      if (options.ringFirst) expect((await api("/api/app/line/mode", { mode: "overflow" })).status).toBe(200);
      return { ...made, api, dashboard };
    }

    it("looks up the carrier from the business number and shows one Verizon code per choice", async () => {
      const { api, dashboard, telnyx } = await liveShop();
      const saved = await api("/api/app/line/business-number", { number: "(941) 555-0177" });
      expect(saved.status).toBe(200);
      const { line } = await dashboard();
      expect(line.business.number).toBe("+19415550177");
      expect(line.business.carrier?.family).toBe("verizon");
      // New shops start on "Otto answers every call": *72. "Ring my phone first" would ring about 30 seconds.
      expect(line.business.plan?.on).toBe("*729415550123");
      expect((line.business as { ringFirstSeconds?: number | null }).ringFirstSeconds).toBe(30);
      await api("/api/app/line/mode", { mode: "overflow" });
      const ringFirst = (await dashboard()).line.business;
      expect(ringFirst.plan?.on).toBe("*719415550123");
      expect(ringFirst.plan?.off).toBe("*73");
      expect(ringFirst.plan?.dialLink).toBe("tel:%2A719415550123");
      // Saving the same number again does not pay for another lookup.
      await api("/api/app/line/business-number", { number: "941-555-0177" });
      expect(telnyx.calls.filter((call) => call.url.includes("/number_lookup/"))).toHaveLength(1);
    });

    it("new shops start on every call (**21); Ring my phone first is one code that covers no answer (10 seconds), Decline and no signal", async () => {
      const { api, dashboard } = await liveShop({ carriers: { "+19415550177": { name: "AT&T Mobility", type: "mobile" } } });
      await api("/api/app/line/business-number", { number: "9415550177" });
      const start = (await dashboard()).line as unknown as { mode: string; business: { plan: { on: string; forwardsAll: boolean }; ringFirstSeconds: number | null } };
      expect(start).toMatchObject({ mode: "always", business: { plan: { on: "**21*19415550123#", forwardsAll: true }, ringFirstSeconds: 10 } });
      expect((await api("/api/app/line/mode", { mode: "overflow" })).status).toBe(200);
      const { plan } = (await dashboard()).line.business;
      expect(plan?.on).toBe("**61*19415550123**10#");
      expect(plan?.off).toBe("##002#");
      expect(plan?.dialLink).toBe("tel:%2A%2A61%2A19415550123%2A%2A10%23");
      // No phone-settings step up front any more.
      expect(plan).not.toHaveProperty("iphoneTip");
    });

    it("asks which phone company when the lookup can't tell, and accepts the owner's pick", async () => {
      const { api, dashboard } = await liveShop({ carriers: { "+19415550177": { name: "", type: "mobile" } } });
      await api("/api/app/line/business-number", { number: "9415550177" });
      expect((await dashboard()).line.business.plan?.on).toBeNull();
      await api("/api/app/line/business-number", { number: "9415550177", family: "gsm" });
      expect((await dashboard()).line.business.plan?.on).toBe("**21*19415550123#");
    });

    it("caps our test calls at 20 a day per shop, durably: after a restart the 21st becomes a call-from-another-phone test", async () => {
      const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" } });
      expect((await made.api("/api/app/line/business-number", { number: "9415550177" })).status).toBe(200);
      const servers: Server[] = [];
      try {
        let statuses: number[] = [];
        // Each batch of five runs on a fresh handler: the in-memory 6 an hour limiter starts over, only the database count survives.
        for (let batch = 0; batch < 5; batch += 1) {
          const handler = createRequestHandler({ env: made.env, store: made.store, calendar: new InMemoryCalendar(), clock: made.clock, integrations: {}, logger: () => undefined, fetcher: made.telnyx.fetcher });
          const restarted = createServer(handler);
          servers.push(restarted);
          await new Promise<void>((resolve) => restarted.listen(0, "127.0.0.1", resolve));
          const base = `http://127.0.0.1:${(restarted.address() as { port: number }).port}`;
          const { csrf } = await (await fetch(`${base}/api/app/dashboard`, { headers: { cookie: made.cookie } })).json() as { csrf: string };
          for (let i = 0; i < (batch < 4 ? 5 : 1); i += 1) {
            const sent = await fetch(`${base}/api/app/line/check`, { method: "POST", headers: { cookie: made.cookie, "content-type": "application/json", "x-csrf-token": csrf }, body: "{}" });
            statuses.push(sent.status);
          }
        }
        expect(statuses.every((status) => status === 200)).toBe(true);
        // The 21st places no call: the owner is asked to call from another phone instead (a manual test is never capped).
        expect(made.telnyx.calls.filter((call) => call.url.endsWith("/v2/calls"))).toHaveLength(20);
        // The record says capped (not "we couldn't call you"): the card names the daily limit.
        expect((await made.dashboard()).line.check).toMatchObject({ method: "manual", capped: true, autoFailed: false });
        // A day later the allowance is back.
        made.clock.at = new Date(made.clock.at.getTime() + 25 * 60 * 60_000);
        expect((await made.api("/api/app/line/check")).status).toBe(200);
      } finally {
        await Promise.all(servers.map((one) => new Promise<void>((resolve) => one.close(() => resolve()))));
      }
    });

    it("placeCheckCall rejects: the allowance and the tested number are returned, so failed calls never cap the shop", async () => {
      const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" } });
      expect((await made.api("/api/app/line/business-number", { number: "9415550177" })).status).toBe(200);
      const used = async () => JSON.parse(await made.store.getIntegrationSecret(made.account.tenantId, "allowance", "forwarding-check") ?? "[]") as number[];
      const tested = async () => JSON.parse(await made.store.getIntegrationSecret(made.account.tenantId, "allowance", "forwarding-check-numbers") ?? "[]") as unknown[];
      made.telnyx.checkCall.fail = "http";
      for (let i = 0; i < 5; i += 1) expect((await made.api("/api/app/line/check")).status).toBe(200);
      expect(made.telnyx.calls.filter((call) => call.url.endsWith("/v2/calls"))).toHaveLength(5);
      expect(await used()).toHaveLength(0);
      expect(await tested()).toHaveLength(0);
      expect((await made.dashboard()).line.check).toMatchObject({ method: "manual", autoFailed: true });
      // Telnyx is back: the next test places a call and only that one counts.
      made.telnyx.checkCall.fail = false;
      expect((await made.api("/api/app/line/check")).status).toBe(200);
      expect((await made.dashboard()).line.check).toMatchObject({ method: "auto" });
      expect(await used()).toHaveLength(1);
      expect(await tested()).toHaveLength(1);
    });

    it("a dropped connection, a timeout or a 5xx (the call may have gone out) keeps its allowance; only a Telnyx 4xx refusal gives it back", async () => {
      const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" } });
      expect((await made.api("/api/app/line/business-number", { number: "9415550177" })).status).toBe(200);
      for (const [index, failure] of (["network", "server"] as const).entries()) {
        made.telnyx.checkCall.fail = failure;
        expect((await made.api("/api/app/line/check")).status).toBe(200);
        expect(JSON.parse(await made.store.getIntegrationSecret(made.account.tenantId, "allowance", "forwarding-check") ?? "[]")).toHaveLength(index + 1);
        // The same number each time, so the tested-numbers list grows by one entry per kept claim.
        expect(JSON.parse(await made.store.getIntegrationSecret(made.account.tenantId, "allowance", "forwarding-check-numbers") ?? "[]")).toHaveLength(index + 1);
      }
    });

    it("a refusal returns only its own claim: a request that claimed in between keeps its allowance", async () => {
      const store = new InMemoryStore();
      const at = Date.parse("2026-12-05T15:00:00.000Z");
      const clock = { now: () => new Date(at) };
      const first = await claimDailyAllowanceAt(store, clock, "shop", "forwarding-check", 20);
      clock.now = () => new Date(at + 5);
      const second = await claimDailyAllowanceAt(store, clock, "shop", "forwarding-check", 20);
      expect([first, second]).toEqual([at, at + 5]);
      await returnDailyAllowanceAt(store, "shop", "forwarding-check", first!);
      expect(JSON.parse((await store.getIntegrationSecret("shop", "allowance", "forwarding-check"))!)).toEqual([at + 5]);
      // Returned once only; a second return of the same claim does nothing.
      await returnDailyAllowanceAt(store, "shop", "forwarding-check", first!);
      expect(JSON.parse((await store.getIntegrationSecret("shop", "allowance", "forwarding-check"))!)).toEqual([at + 5]);
    });

    it("a database error while the allowance is claimed still stops the test call (fails closed)", async () => {
      const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" } });
      expect((await made.api("/api/app/line/business-number", { number: "9415550177" })).status).toBe(200);
      const read = made.store.getIntegrationSecret.bind(made.store);
      made.store.getIntegrationSecret = async (tenantId, provider, key) => {
        if (provider === "allowance" && key === "forwarding-check") throw new Error("database unavailable");
        return read(tenantId, provider, key);
      };
      expect((await made.api("/api/app/line/check")).status).toBeGreaterThanOrEqual(500);
      expect(made.telnyx.calls.filter((call) => call.url.endsWith("/v2/calls"))).toHaveLength(0);
    });

    it("places no test call when the tested-numbers list can't be read (fails closed)", async () => {
      const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" } });
      expect((await made.api("/api/app/line/business-number", { number: "9415550177" })).status).toBe(200);
      const read = made.store.getIntegrationSecret.bind(made.store);
      made.store.getIntegrationSecret = async (tenantId, provider, key) => {
        if (provider === "allowance" && key === "forwarding-check-numbers") throw new Error("database unavailable");
        return read(tenantId, provider, key);
      };
      expect((await made.api("/api/app/line/check")).status).toBeGreaterThanOrEqual(500);
      expect(made.telnyx.calls.filter((call) => call.url.endsWith("/v2/calls"))).toHaveLength(0);
    });

    it("places no test call to a 4th different business number in a day", async () => {
      const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" } });
      for (const number of ["9415550171", "9415550172", "9415550173"]) {
        expect((await made.api("/api/app/line/business-number", { number })).status).toBe(200);
        expect((await made.api("/api/app/line/check")).status).toBe(200);
      }
      // The same number again is fine.
      expect((await made.api("/api/app/line/check")).status).toBe(200);
      expect((await made.api("/api/app/line/business-number", { number: "9415550174" })).status).toBe(200);
      expect((await made.api("/api/app/line/check")).status).toBe(200);
      // No call to the 4th number; the owner tests it by calling from another phone.
      expect(made.telnyx.calls.some((call) => call.url.endsWith("/v2/calls") && (call.body as { to?: string })?.to === "+19415550174")).toBe(false);
      expect((await made.dashboard()).line.check).toMatchObject({ method: "manual", capped: true, autoFailed: false });
    });

    it("refuses the Call Otto number itself and a bad number", async () => {
      const { api } = await liveShop();
      expect((await api("/api/app/line/business-number", { number: "+19415550123" })).status).toBe(400);
      expect((await api("/api/app/line/business-number", { number: "555" })).status).toBe(400);
      // Premium and non-US area codes are never dialed (toll fraud).
      for (const number of ["9005550101", "9765550101", "8765550101", "8095550101", "4165550101"]) {
        const refused = await api("/api/app/line/business-number", { number });
        expect(refused.status, number).toBe(400);
        expect(((await refused.json()) as { error: string }).error).toMatch(/regular US mobile or business number/);
      }
    });

    it("Test my forwarding rings the business phone, confirms when it reaches the shop, and leaves no call record", async () => {
      const { api, dashboard, telnyx, store, account, baseUrl, privateKey, clock } = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" } });
      await api("/api/app/line/business-number", { number: "9415550177" });
      await api("/api/app/line/check");
      const dial = telnyx.calls.find((call) => call.url.endsWith("/v2/calls"));
      expect(dial?.body).toMatchObject({ connection_id: "check-connection", to: "+19415550177", from: "+15555550199" });
      expect((await dashboard()).line.check).toMatchObject({ status: "calling", method: "auto" });

      const init = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id: "evt-check", occurred_at: clock.now().toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+19415550123", telnyx_end_user_target: "+15555550199", call_control_id: "v3:forwarded-check", assistant_id: "assistant-1" } } });
      const reply = await fetch(`${baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(init, privateKey, clock.now()), body: init });
      expect(reply.status).toBe(200);
      expect(((await reply.json()) as { dynamic_variables: { call_access: string } }).dynamic_variables.call_access).toBe("forwarding_check");
      expect(telnyx.calls.some((call) => call.url.endsWith("/calls/v3%3Acheck-call/actions/hangup"))).toBe(true);
      expect((await dashboard()).line.check.status).toBe("passed");

      const ended = JSON.stringify({ data: { record_type: "event", event_type: "call.conversation.ended", id: "evt-check-end", occurred_at: clock.now().toISOString(), payload: { assistant_id: "assistant-1", call_control_id: "v3:forwarded-check", from: "+15555550199", duration_sec: 4, messages: [] } } });
      expect((await fetch(`${baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(ended, privateKey, clock.now()), body: ended })).status).toBe(200);
      expect(await store.listCalls(account.tenantId, 10)).toHaveLength(0);
    });

    describe("says exactly what happened to the test call", () => {
      async function started() {
        const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" } });
        await made.api("/api/app/line/business-number", { number: "9415550177" });
        await made.api("/api/app/line/check");
        // Webhooks for our check leg: Telnyx echoes the client_state we dialed with on every event.
        const send = async (event: string, secondsAfter: number, extra: Record<string, unknown> = {}) => {
          const at = new Date(made.clock.now().getTime() + secondsAfter * 1_000);
          // The client_state we dialed with (shop + test start), exactly as Telnyx echoes it back.
          const clientState = (made.telnyx.calls.filter((call) => call.url.endsWith("/v2/calls")).at(-1)!.body as { client_state: string }).client_state;
          const body = JSON.stringify({ data: { record_type: "event", event_type: event, id: `evt-${event}-${secondsAfter}`, occurred_at: at.toISOString(), payload: { call_control_id: "v3:check-call", client_state: clientState, ...extra } } });
          return fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(body, made.privateKey, made.clock.now()), body });
        };
        return { ...made, send };
      }

      it("picked up in 2 seconds (call screening): says what the call is instead of dead air, hangs up, and names the fix", async () => {
        const { send, telnyx, dashboard, store, account } = await started();
        expect((await dashboard()).line.check).toMatchObject({ status: "calling", callerId: "+15555550199" });
        expect((await send("call.answered", 2)).status).toBe(200);
        const spoke = telnyx.calls.find((call) => call.url.endsWith("/calls/v3%3Acheck-call/actions/speak"));
        expect((spoke?.body as { payload: string }).payload).toContain("testing your call forwarding");
        await send("call.speak.ended", 12);
        expect(telnyx.calls.some((call) => call.url.endsWith("/calls/v3%3Acheck-call/actions/hangup"))).toBe(true);
        expect((await dashboard()).line.check.status).toBe("calling");
        await send("call.hangup", 13, { hangup_cause: "normal_clearing" });
        expect((await dashboard()).line.check).toMatchObject({ status: "phone_answers", answeredAfterSec: 2 });
        expect((await dashboard()).line.confirmedAt).toBeNull();
        expect(await store.listCalls(account.tenantId, 10)).toHaveLength(0);
      });

      it("dials with Premium AMD iOS call screening detection, and rings long enough for Verizon's 30 seconds", async () => {
        const { telnyx } = await started();
        const dial = telnyx.calls.filter((call) => call.url.endsWith("/v2/calls")).at(-1)!.body as { answering_machine_detection: string; timeout_secs: number };
        expect(dial.answering_machine_detection).toBe("premium_ios_call_screening_detection");
        expect(dial.timeout_secs).toBeGreaterThanOrEqual(45);
      });

      it("Telnyx hears the phone's own screener (iOS call screening, Live Voicemail): 'phone answers' at once, explained, then hung up", async () => {
        const { send, telnyx, dashboard, store, account } = await started();
        await send("call.answered", 2);
        expect((await dashboard()).line.check.status).toBe("calling");
        // Telnyx's real order: a first "machine" verdict for Apple's screener, then the screening tone.
        await send("call.machine.premium.detection.ended", 4, { result: "machine" });
        expect((await dashboard()).line.check.status).toBe("calling");
        expect((await send("call.machine.premium.call_screening.detected", 5, { result: "screening" })).status).toBe(200);
        // No waiting for the call to end: the app shows it now.
        expect((await dashboard()).line.check).toMatchObject({ status: "phone_answers", answeredAfterSec: 2 });
        const spoke = telnyx.calls.find((call) => call.url.endsWith("/calls/v3%3Acheck-call/actions/speak"));
        expect((spoke?.body as { payload: string }).payload).toContain("Your phone picked up this test call");
        await send("call.speak.ended", 12);
        expect(telnyx.calls.some((call) => call.url.endsWith("/calls/v3%3Acheck-call/actions/hangup"))).toBe(true);
        await send("call.machine.premium.detection.ended", 13, { result: "human_residence" });
        await send("call.hangup", 14, { hangup_cause: "normal_clearing" });
        expect((await dashboard()).line.check.status).toBe("phone_answers");
        expect((await dashboard()).line.confirmedAt).toBeNull();
        expect(await store.listCalls(account.tenantId, 10)).toHaveLength(0);
      });

      it("Apple's screening prompt ending with no tone (greeting.ended: prompt_ended) is 'phone answers' too, not voicemail", async () => {
        const { send, dashboard } = await started();
        await send("call.answered", 2);
        await send("call.machine.premium.detection.ended", 4, { result: "machine" });
        await send("call.machine.premium.greeting.ended", 9, { result: "prompt_ended" });
        expect((await dashboard()).line.check.status).toBe("phone_answers");
        await send("call.hangup", 14, { hangup_cause: "normal_clearing" });
        expect((await dashboard()).line.check.status).toBe("phone_answers");
      });

      it("a person picking up (Premium AMD: human) is 'you answered', not the phone answering itself", async () => {
        const { send, dashboard } = await started();
        await send("call.answered", 4);
        await send("call.machine.premium.detection.ended", 6, { result: "human_residence" });
        await send("call.hangup", 16, { hangup_cause: "normal_clearing", hangup_source: "callee" });
        expect((await dashboard()).line.check).toMatchObject({ status: "you_answered", personHungUp: true });
      });

      it("a human-sounding pickup that stays on until we hang up (Live Voicemail, walk 11-30) is the phone answering itself", async () => {
        const { send, dashboard } = await started();
        await send("call.answered", 2);
        await send("call.machine.premium.detection.ended", 4, { result: "human_residence" });
        await send("call.hangup", 14, { hangup_cause: "normal_clearing", hangup_source: "caller" });
        expect((await dashboard()).line.check).toMatchObject({ status: "you_answered", personHungUp: false });
      });

      it("Test again while the last test call is still up: hangs that one up first, and still hangs it up when its explanation ends", async () => {
        const { send, telnyx, dashboard, api, clock, baseUrl, privateKey } = await started();
        await send("call.answered", 2);
        await send("call.machine.premium.call_screening.detected", 5, { result: "screening" });
        expect((await dashboard()).line.check.status).toBe("phone_answers");
        const oldState = (telnyx.calls.filter((call) => call.url.endsWith("/v2/calls")).at(-1)!.body as { client_state: string }).client_state;
        const before = telnyx.calls.length;
        clock.at = new Date(clock.at.getTime() + 8_000);
        expect((await api("/api/app/line/check")).status).toBe(200);
        const after = telnyx.calls.slice(before).map((call) => call.url);
        const hangup = after.findIndex((url) => url.endsWith("/calls/v3%3Acheck-call/actions/hangup"));
        const dial = after.findIndex((url) => url.endsWith("/v2/calls"));
        expect(hangup).toBeGreaterThanOrEqual(0);
        expect(dial).toBeGreaterThan(hangup);
        expect((await dashboard()).line.check.status).toBe("calling");
        // The old leg's explanation ends after the new test started: it's still ours, so it's still hung up.
        const ended = JSON.stringify({ data: { record_type: "event", event_type: "call.speak.ended", id: "evt-old-speak", occurred_at: clock.now().toISOString(), payload: { call_control_id: "v3:old-leg", client_state: oldState } } });
        expect((await fetch(`${baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(ended, privateKey, clock.now()), body: ended })).status).toBe(200);
        expect(telnyx.calls.some((call) => call.url.endsWith("/calls/v3%3Aold-leg/actions/hangup"))).toBe(true);
        expect((await dashboard()).line.check.status).toBe("calling");
      }, 15_000);

      it("Decline that lands on a voicemail greeting (Premium AMD: machine) is voicemail, not 'phone answers'", async () => {
        const { send, dashboard } = await started();
        await send("call.answered", 3);
        await send("call.machine.premium.detection.ended", 6, { result: "machine" });
        await send("call.hangup", 20, { hangup_cause: "normal_clearing" });
        expect((await dashboard()).line.check.status).toBe("voicemail");
      });

      it("picked up after 25 seconds with no forward: their voicemail has it", async () => {
        const { send, dashboard } = await started();
        await send("call.answered", 25);
        await send("call.hangup", 40, { hangup_cause: "normal_clearing" });
        expect((await dashboard()).line.check.status).toBe("voicemail");
      });

      it("rang out with nobody picking up: not reached, as soon as the call ends", async () => {
        const { send, dashboard } = await started();
        await send("call.hangup", 60, { hangup_cause: "timeout" });
        expect((await dashboard()).line.check.status).toBe("not_reached");
      });

      it("declined but nothing forwarded it", async () => {
        const { send, dashboard } = await started();
        await send("call.hangup", 6, { hangup_cause: "call_rejected" });
        expect((await dashboard()).line.check.status).toBe("declined");
      });

      it("forwarded to Call Otto: passes, and says nothing on our leg", async () => {
        const { send, telnyx, dashboard, baseUrl, privateKey, clock } = await started();
        const init = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id: "evt-fwd", occurred_at: clock.now().toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+19415550123", telnyx_end_user_target: "+15555550199", call_control_id: "v3:forwarded-check", assistant_id: "assistant-1" } } });
        await fetch(`${baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(init, privateKey, clock.now()), body: init });
        await send("call.answered", 24);
        await send("call.hangup", 25, { hangup_cause: "normal_clearing" });
        expect(telnyx.calls.some((call) => call.url.endsWith("/actions/speak"))).toBe(false);
        expect((await dashboard()).line.check.status).toBe("passed");
      });

      describe("ring first is timed by our own call", () => {
        async function ringFirstTest(carrierName = "T-Mobile USA") {
          const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" }, carriers: { "+19415550177": { name: carrierName, type: "mobile" } }, ringFirst: true });
          await made.api("/api/app/line/business-number", { number: "9415550177" });
          await made.api("/api/app/line/check");
          const arrives = async (afterSec: number, id: string) => {
            made.clock.at = new Date(made.clock.at.getTime() + afterSec * 1_000);
            const init = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id, occurred_at: made.clock.now().toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+19415550123", telnyx_end_user_target: "+15555550199", call_control_id: `v3:${id}`, assistant_id: "assistant-1" } } });
            return fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(init, made.privateKey, made.clock.now()), body: init });
          };
          type Line = { check: { status: string; forwardedAfterSec: number | null; code?: string | null }; business: { update: { clearFirst: string | null; leavingEveryCall?: boolean } | null; lastTest: { mode: string; rangSeconds: number | null } | null; mayForwardAll: boolean; plan: { on: string | null; off: string | null; everyCallOff?: string | null; everyCallOffDialLink?: string | null; retry?: string | null; extras?: string[] } | null } };
          const line = async () => ((await made.dashboard()) as unknown as { line: Line }).line;
          return { ...made, arrives, line };
        }

        it("reached Otto in 2 seconds with ring first picked: every call is still forwarded, so the one clear code shows", async () => {
          const made = await ringFirstTest();
          expect((await made.arrives(2, "fast")).status).toBe(200);
          const line = await made.line();
          expect(line.check).toMatchObject({ status: "forwards_all", forwardedAfterSec: 2 });
          // What clears it is the code that turns every call off (forward-all is what's on): ##002#, which is ring
          // first's own off code on every GSM network now (walk 11-30).
          expect(line.business).toMatchObject({ update: { clearFirst: "##002#", leavingEveryCall: true }, plan: { off: "##002#", everyCallOff: "##002#", everyCallOffDialLink: "tel:%23%23002%23", retry: "clear" }, lastTest: null, mayForwardAll: true });
          // Then they clear it, redial the ring-first code and test again: Otto answers 12 s after our call went out,
          // about 10 s of ringing once call setup is left out.
          made.clock.at = new Date(made.clock.at.getTime() + 60_000);
          await made.api("/api/app/line/check");
          await made.arrives(12, "rang");
          const after = await made.line();
          expect(after.check.status).toBe("passed");
          expect(after.business).toMatchObject({ update: null, lastTest: { mode: "ring-first", rangSeconds: 10, timed: true }, mayForwardAll: false });
        });

        /** Another test, a minute later, that reaches Otto after `afterSec`. */
        async function testAgain(made: Awaited<ReturnType<typeof ringFirstTest>>, afterSec: number, id: string) {
          made.clock.at = new Date(made.clock.at.getTime() + 60_000);
          await made.api("/api/app/line/check");
          await made.arrives(afterSec, id);
          return made.line();
        }

        it("T-Mobile family: **004 first (no answer, busy, no signal), then clear ##002#, then **61 instead, then help; **61 keeps the extra codes after a pass", async () => {
          const made = await ringFirstTest("Aerial Communications");
          const first = await made.line();
          expect(first.business.plan).toMatchObject({ off: "##002#", retry: null, offEach: ["##61#", "##62#", "##67#"] });
          expect(first.business.plan!.on).toMatch(/^\*\*61\*1\d{10}\*\*10#$/);
          // The other two published codes, typed after the first: unreachable, then busy.
          expect(first.business.plan!.extras![0]).toMatch(/^\*\*62\*1\d{10}#$/);
          expect(first.business.plan!.extras![1]).toMatch(/^\*\*67\*1\d{10}#$/);
          await made.arrives(2, "miss-1");
          expect((await made.line()).business.plan).toMatchObject({ off: "##002#", everyCallOff: "##002#", retry: "clear" });
          expect((await made.line()).business.update).toMatchObject({ clearFirst: "##002#", leavingEveryCall: true });
          const second = await testAgain(made, 2, "miss-2");
          expect(second.check.status).toBe("forwards_all");
          expect(second.business.plan).toMatchObject({ off: "##002#", retry: "instead" });
          // The same code with the number written the other way: no leading 1, the ring time kept.
          expect(second.business.plan!.on).toMatch(/^\*\*61\*\d{10}\*\*10#$/);
          const third = await testAgain(made, 2, "miss-3");
          expect(third.business.plan).toMatchObject({ retry: "help" });
          // Never loops: one more miss is still help, not another code.
          const fourth = await testAgain(made, 2, "miss-4");
          expect(fourth.business.plan).toMatchObject({ retry: "help" });
          const passed = await testAgain(made, 12, "rang");
          expect(passed.check.status).toBe("passed");
          // **61 worked, so it stays, with busy and no signal as the optional extras.
          expect(passed.business.plan!.on).toMatch(/^\*\*61\*/);
          expect(passed.business.plan!.extras).toHaveLength(2);
          expect(passed.business.plan!.extras![0]).toMatch(/^\*\*62\*\d{10}#$/);
          expect(passed.business.plan!.extras![1]).toMatch(/^\*\*67\*\d{10}#$/);
          expect(passed.business.lastTest).toMatchObject({ mode: "ring-first", rangSeconds: 10, timed: true });
        });

        // Review 12-03, round 3: three ring-first tests in a row that end in the owner's voicemail. Each is a miss, so
        // the codes move on each time: clear and retry, then the other form, then help. (They used to stay at 0.)
        // Final review: the miss is counted when the test is settled as voicemail, from whichever event settles it,
        // and once per test. Before, only the first hangup counted, so "answered, hangup, then a late machine
        // verdict" showed voicemail but never moved the codes on.
        it("a voicemail miss counts once per test in either order of events (machine then hangup, hangup then a late machine), duplicates included", async () => {
          const made = await ringFirstTest("T-Mobile USA");
          const misses = () => made.store.getIntegrationSecret(made.account.tenantId, "forwarding", "ring_first_misses");
          let run = 0;
          let sent = 0;
          const events = (first: boolean) => {
            run += 1;
            const clientState = (made.telnyx.calls.filter((call) => call.url.endsWith("/v2/calls")).at(-1)!.body as { client_state: string }).client_state;
            void first;
            return async (event: string, secondsAfter: number, extra: Record<string, unknown> = {}) => {
              sent += 1;
              const at = new Date(made.clock.now().getTime() + secondsAfter * 1_000);
              const body = JSON.stringify({ data: { record_type: "event", event_type: event, id: `evt-order-${run}-${sent}`, occurred_at: at.toISOString(), payload: { call_control_id: "v3:check-call", client_state: clientState, ...extra } } });
              return fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(body, made.privateKey, made.clock.now()), body });
            };
          };
          const nextTest = async () => {
            made.clock.at = new Date(made.clock.at.getTime() + 120_000);
            await made.api("/api/app/line/check");
          };
          const MACHINE = "call.machine.premium.detection.ended";

          // Test 1, machine first: picked up fast, the verdict says machine, then the call ends.
          let send = events(true);
          await send("call.answered", 3);
          await send(MACHINE, 6, { result: "machine" });
          // Not settled yet (the call is still up): nothing counted.
          expect(await misses()).toBeNull();
          await send("call.hangup", 20, { hangup_cause: "normal_clearing" });
          expect((await made.line()).check.status).toBe("voicemail");
          expect(await misses()).toBe("1");
          // The same events sent again, in any order, never count the same test twice.
          await send("call.hangup", 21, { hangup_cause: "normal_clearing" });
          await send(MACHINE, 22, { result: "machine" });
          await send("call.hangup", 23, { hangup_cause: "normal_clearing" });
          expect(await misses()).toBe("1");
          expect((await made.line()).business.plan).toMatchObject({ retry: "clear" });

          // Test 2, hangup first: picked up fast and ended with no verdict (it reads as the phone answering), then
          // the machine verdict arrives late and settles it as voicemail. That late event is what counts the miss.
          await nextTest();
          send = events(false);
          await send("call.answered", 3);
          await send("call.hangup", 8, { hangup_cause: "normal_clearing" });
          expect((await made.line()).check.status).toBe("phone_answers");
          expect(await misses()).toBe("1");
          await send(MACHINE, 9, { result: "machine" });
          expect((await made.line()).check.status).toBe("voicemail");
          expect(await misses()).toBe("2");
          await send(MACHINE, 10, { result: "machine" });
          await send("call.hangup", 11, { hangup_cause: "normal_clearing" });
          expect(await misses()).toBe("2");
          expect((await made.line()).business.plan).toMatchObject({ retry: "instead" });

          // Test 3, hangup first again: the ladder keeps moving (it used to offer the same failed code forever).
          await nextTest();
          send = events(false);
          await send("call.answered", 3);
          await send("call.hangup", 8, { hangup_cause: "normal_clearing" });
          await send(MACHINE, 9, { result: "machine" });
          expect(await misses()).toBe("3");
          expect((await made.line()).business.plan).toMatchObject({ retry: "help" });

          // A test that is not a voicemail miss counts nothing, whatever arrives: a person's voice, then the hangup.
          await nextTest();
          send = events(false);
          await send("call.answered", 3);
          await send(MACHINE, 5, { result: "human_residence" });
          await send("call.hangup", 8, { hangup_cause: "normal_clearing" });
          expect((await made.line()).check.status).toBe("you_answered");
          expect(await misses()).toBe("3");
        }, 20_000);

        // Review 12-03, round 5: the miss is saved before the test is marked counted. If marking fails, the miss is
        // already counted (a retry may count it again, moving the codes one step further), never lost.
        it("a voicemail miss is never lost when marking the test counted fails", async () => {
          const made = await ringFirstTest("T-Mobile USA");
          const misses = () => made.store.getIntegrationSecret(made.account.tenantId, "forwarding", "ring_first_misses");
          const clientState = (made.telnyx.calls.filter((call) => call.url.endsWith("/v2/calls")).at(-1)!.body as { client_state: string }).client_state;
          const save = made.store.saveIntegrationSecret.bind(made.store);
          let failed = 0;
          made.store.saveIntegrationSecret = async (tenantId, provider, key, value) => {
            if (key === "check" && value.includes("\"missCounted\":true") && failed === 0) { failed += 1; throw new Error("synthetic store failure"); }
            return save(tenantId, provider, key, value);
          };
          let sent = 0;
          const send = async (event: string, secondsAfter: number, extra: Record<string, unknown> = {}) => {
            sent += 1;
            const at = new Date(made.clock.now().getTime() + secondsAfter * 1_000);
            const body = JSON.stringify({ data: { record_type: "event", event_type: event, id: `evt-fail-${sent}`, occurred_at: at.toISOString(), payload: { call_control_id: "v3:check-call", client_state: clientState, ...extra } } });
            return fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(body, made.privateKey, made.clock.now()), body });
          };
          await send("call.answered", 3);
          await send("call.machine.premium.detection.ended", 6, { result: "machine" });
          await send("call.hangup", 20, { hangup_cause: "normal_clearing" });
          expect(failed).toBe(1);
          expect(await misses()).toBe("1");
        }, 20_000);

        it.each(["T-Mobile USA", "AT&T Mobility"] as const)("three ring-first tests that end in voicemail on %s: clear and retry, the other form, then help", async (carrierName) => {
          const made = await ringFirstTest(carrierName);
          const misses = () => made.store.getIntegrationSecret(made.account.tenantId, "forwarding", "ring_first_misses");
          const firstCode = (await made.line()).check.code!;
          expect(firstCode).toMatch(/^\*\*61\*1\d{10}\*\*10#$/);
          let run = 0;
          const voicemailTest = async () => {
            run += 1;
            if (run > 1) {
              made.clock.at = new Date(made.clock.at.getTime() + 120_000);
              await made.api("/api/app/line/check");
            }
            const clientState = (made.telnyx.calls.filter((call) => call.url.endsWith("/v2/calls")).at(-1)!.body as { client_state: string }).client_state;
            const send = async (event: string, secondsAfter: number, extra: Record<string, unknown> = {}) => {
              const at = new Date(made.clock.now().getTime() + secondsAfter * 1_000);
              const body = JSON.stringify({ data: { record_type: "event", event_type: event, id: `evt-vm-${run}-${event}`, occurred_at: at.toISOString(), payload: { call_control_id: "v3:check-call", client_state: clientState, ...extra } } });
              return fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(body, made.privateKey, made.clock.now()), body });
            };
            // The carrier's voicemail picked up after 25 seconds: the 10-second forward never fired.
            await send("call.answered", 25);
            await send("call.hangup", 40, { hangup_cause: "normal_clearing" });
            made.clock.at = new Date(made.clock.at.getTime() + 41_000);
            return made.line();
          };
          expect(await misses()).toBeNull();
          const one = await voicemailTest();
          expect(one.check.status).toBe("voicemail");
          expect(await misses()).toBe("1");
          expect(one.business.plan).toMatchObject({ retry: "clear", on: firstCode, off: "##002#" });
          const two = await voicemailTest();
          expect(two.check.status).toBe("voicemail");
          expect(await misses()).toBe("2");
          expect(two.business.plan).toMatchObject({ retry: "instead" });
          expect(two.business.plan!.on).not.toBe(firstCode);
          expect(two.business.plan!.on).toMatch(carrierName === "AT&T Mobility" ? /^\*\*61\*\d{10}#$/ : /^\*\*61\*\d{10}\*\*10#$/);
          const three = await voicemailTest();
          expect(three.check.status).toBe("voicemail");
          expect(await misses()).toBe("3");
          expect(three.business.plan).toMatchObject({ retry: "help" });
          // A redelivered hangup for the same test never counts twice.
          const clientState = (made.telnyx.calls.filter((call) => call.url.endsWith("/v2/calls")).at(-1)!.body as { client_state: string }).client_state;
          const again = JSON.stringify({ data: { record_type: "event", event_type: "call.hangup", id: "evt-vm-again", occurred_at: made.clock.now().toISOString(), payload: { call_control_id: "v3:check-call", client_state: clientState, hangup_cause: "normal_clearing" } } });
          await fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(again, made.privateKey, made.clock.now()), body: again });
          expect(await misses()).toBe("3");
        }, 20_000);

        it("a legacy carrier name saved as unknown before these names were known is placed again; a picked carrier stays", async () => {
          const made = await ringFirstTest("Aerial Communications");
          const tenantId = made.account.tenantId;
          await made.store.saveIntegrationSecret(tenantId, "forwarding", "carrier", JSON.stringify({ name: "Aerial Communications", lineType: "mobile", family: "unknown", chosen: false }));
          const placed = await made.line();
          expect(placed.business.plan!.on).toMatch(/^\*\*61\*1/);
          expect(placed.business.plan).toMatchObject({ off: "##002#" });
          await made.store.saveIntegrationSecret(tenantId, "forwarding", "carrier", JSON.stringify({ name: "Aerial Communications", lineType: "mobile", family: "verizon", chosen: true }));
          expect((await made.line()).business.plan!.on).toMatch(/^\*71/);
        });

        it("AT&T family: **004 first, then clear with ##002#, then Try this code instead (**61), then help; **61 stays once it works", async () => {
          const made = await ringFirstTest("AT&T Mobility");
          expect((await made.line()).business.plan).toMatchObject({ off: "##002#", retry: null, network: "att" });
          expect((await made.line()).business.plan!.on).toMatch(/^\*\*61\*1\d{10}\*\*10#$/);
          await made.arrives(2, "miss-1");
          const first = await made.line();
          expect(first.business.plan).toMatchObject({ off: "##002#", retry: "clear" });
          expect(first.business.plan!.on).toMatch(/^\*\*61\*1/);
          const second = await testAgain(made, 2, "miss-2");
          expect(second.business.plan).toMatchObject({ retry: "instead" });
          // AT&T's other form: no leading 1 and no ring time.
          expect(second.business.plan!.on).toMatch(/^\*\*61\*\d{10}#$/);
          expect(second.business.plan!.extras).toEqual([expect.stringMatching(/^\*\*62\*\d{10}#$/), expect.stringMatching(/^\*\*67\*\d{10}#$/)]);
          // The next test proves the code that's on screen now: the per-leg one.
          made.clock.at = new Date(made.clock.at.getTime() + 60_000);
          await made.api("/api/app/line/check");
          expect((await made.line()).check.code).toMatch(/^\*\*61\*/);
          await made.arrives(2, "miss-3");
          expect((await made.line()).business.plan).toMatchObject({ retry: "help" });
          const passed = await testAgain(made, 12, "rang");
          expect(passed.check.status).toBe("passed");
          expect(passed.business.update).toBeNull();
          expect(passed.business.plan!.on).toMatch(/^\*\*61\*/);
        });

        it("another phone starts the ring-first codes over", async () => {
          const made = await ringFirstTest("AT&T Mobility");
          await made.arrives(2, "miss-1");
          await testAgain(made, 2, "miss-2");
          expect((await made.line()).business.plan).toMatchObject({ retry: "instead" });
          await made.api("/api/app/line/business-number", { number: "9415550178" });
          await made.api("/api/app/line/business-number", { number: "9415550177" });
          const fresh = await made.line();
          expect(fresh.business.plan).toMatchObject({ retry: null });
          expect(fresh.business.plan!.on).toMatch(/^\*\*61\*1/);
        });

        it("nothing reaches Otto 45 seconds after our call went out: not forwarding", async () => {
          const made = await ringFirstTest();
          made.clock.at = new Date(made.clock.at.getTime() + 44_000);
          expect((await made.line()).check.status).toBe("calling");
          made.clock.at = new Date(made.clock.at.getTime() + 2_000);
          expect((await made.line()).check.status).toBe("not_reached");
        });

        it("every call picked: a quick arrival is exactly right and passes", async () => {
          const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" }, carriers: { "+19415550177": { name: "AT&T Mobility", type: "mobile" } } });
          await made.api("/api/app/line/business-number", { number: "9415550177" });
          await made.api("/api/app/line/check");
          made.clock.at = new Date(made.clock.at.getTime() + 2_000);
          const init = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id: "always-fast", occurred_at: made.clock.now().toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+19415550123", telnyx_end_user_target: "+15555550199", call_control_id: "v3:always-fast", assistant_id: "assistant-1" } } });
          await fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(init, made.privateKey, made.clock.now()), body: init });
          const line = (await made.dashboard()).line as unknown as { check: { status: string }; business: { lastTest: { mode: string; rangSeconds: number | null } | null } };
          expect(line.check.status).toBe("passed");
          expect(line.business.lastTest).toMatchObject({ mode: "every-call", rangSeconds: null });
        });

        it("every call picked, but our call rang the phone first: not passed, the every-call code isn't on yet", async () => {
          const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" }, carriers: { "+19415550177": { name: "AT&T Mobility", type: "mobile" } } });
          await made.api("/api/app/line/business-number", { number: "9415550177" });
          await made.api("/api/app/line/check");
          made.clock.at = new Date(made.clock.at.getTime() + 14_000);
          const init = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id: "always-slow", occurred_at: made.clock.now().toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+19415550123", telnyx_end_user_target: "+15555550199", call_control_id: "v3:always-slow", assistant_id: "assistant-1" } } });
          await fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(init, made.privateKey, made.clock.now()), body: init });
          const line = (await made.dashboard()).line as unknown as { check: { status: string }; business: { lastTest: unknown } };
          expect(line.check.status).toBe("rings_first");
          expect(line.business.lastTest).toBeNull();
        });

        it("times from Telnyx's own event time: a webhook handled late never turns a quick forward-all into ring first", async () => {
          const made = await ringFirstTest();
          const sent = made.clock.now().getTime();
          made.clock.at = new Date(sent + 15_000);
          const init = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id: "late", occurred_at: new Date(sent + 2_000).toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+19415550123", telnyx_end_user_target: "+15555550199", call_control_id: "v3:late", assistant_id: "assistant-1" } } });
          await fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(init, made.privateKey, made.clock.now()), body: init });
          expect((await made.line()).check.status).toBe("forwards_all");
        });
      });

      it("a pick-up that beats our own save of the test is retried by Telnyx, not dropped", async () => {
        const { baseUrl, privateKey, clock, account, dashboard } = await started();
        const ahead = new Date(clock.now().getTime() + 60_000).toISOString();
        const early = JSON.stringify({ data: { record_type: "event", event_type: "call.answered", id: "evt-early", occurred_at: clock.now().toISOString(), payload: { call_control_id: "v3:next-call", client_state: Buffer.from(`forwarding-check:${account.tenantId}|${ahead}`).toString("base64") } } });
        expect((await fetch(`${baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(early, privateKey, clock.now()), body: early })).status).toBe(502);
        expect((await dashboard()).line.check.status).toBe("calling");
      });

      it("an older test call finishing late never rewrites the newest test", async () => {
        const { dashboard, baseUrl, privateKey, clock, account } = await started();
        const stale = JSON.stringify({ data: { record_type: "event", event_type: "call.hangup", id: "evt-stale", occurred_at: clock.now().toISOString(), payload: { call_control_id: "v3:older-call", hangup_cause: "timeout", client_state: Buffer.from(`forwarding-check:${account.tenantId}`).toString("base64") } } });
        expect((await fetch(`${baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(stale, privateKey, clock.now()), body: stale })).status).toBe(200);
        expect((await dashboard()).line.check.status).toBe("calling");
      });
    });

    it("the owner calling their own Call Otto number from the business phone is not proof that forwarding works", async () => {
      const { api, dashboard, baseUrl, privateKey, clock } = await liveShop();
      await api("/api/app/line/business-number", { number: "9415550177" });
      const init = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id: "evt-self", occurred_at: clock.now().toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+19415550123", telnyx_end_user_target: "+19415550177", call_control_id: "v3:self", assistant_id: "assistant-1" } } });
      await fetch(`${baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(init, privateKey, clock.now()), body: init });
      expect((await dashboard()).line.confirmedAt).toBeNull();
    });

    it("falls back to calling yourself, and says so plainly when the call never reaches us", async () => {
      const { api, dashboard, telnyx, clock } = await liveShop();
      await api("/api/app/line/business-number", { number: "9415550177" });
      await api("/api/app/line/check");
      expect(telnyx.calls.some((call) => call.url.endsWith("/v2/calls"))).toBe(false);
      expect((await dashboard()).line.check).toMatchObject({ status: "calling", method: "manual" });
      clock.at = new Date(clock.at.getTime() + 2 * 60_000);
      expect((await dashboard()).line.check.status).toBe("not_reached");
    });

    it("a real customer call also proves forwarding works, and is kept as a normal call", async () => {
      const { api, dashboard, store, account, baseUrl, privateKey, clock } = await liveShop();
      await api("/api/app/line/business-number", { number: "9415550177" });
      const init = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id: "evt-customer", occurred_at: clock.now().toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+19415550123", telnyx_end_user_target: "+19415550110", call_control_id: "v3:customer", assistant_id: "assistant-1" } } });
      const reply = await fetch(`${baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(init, privateKey, clock.now()), body: init });
      expect(((await reply.json()) as { dynamic_variables: { call_access: string } }).dynamic_variables.call_access).toBe("allowed");
      expect((await dashboard()).line.confirmedAt).toBeTruthy();
      expect(await store.listCalls(account.tenantId, 10)).toHaveLength(1);
    });

    it("Set it up with me emails support the details needed to call the owner back", async () => {
      const { api, dashboard, store, account } = await liveShop({ env: { SUPPORT_EMAIL: "help@front-office.example", RESEND_API_KEY: "re_synthetic", RESEND_FROM_EMAIL: "alerts@front-office.example" } });
      await api("/api/app/line/business-number", { number: "9415550177" });
      expect((await api("/api/app/line/help")).status).toBe(200);
      expect((await dashboard()).line.helpRequestedAt).toBeTruthy();
      const email = [...store.notifications.values()].find((item) => item.destinationRef === "email:help@front-office.example");
      // Who needs what in the subject, every number readable (never +1...), and the owner's number to call.
      expect(email?.body).toContain("Subject: Help needed: Gulf Air can't forward calls");
      expect(email?.body).toContain("Business number: (941) 555-0177");
      expect(email?.body).toContain("Forwards to: (941) 555-0123 (Otto line)");
      expect(email?.body).not.toMatch(/\+1\d{10}/);
      expect(email?.tenantId).toBe(account.tenantId);
    });

    it("the setup helper's opening facts never say a call-from-another-phone test is calling", async () => {
      const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection", TELNYX_TEMPLATE_ASSISTANT_ID: "template-assistant" }, carriers: { "+19415550177": { name: "AT&T Mobility", type: "mobile" } } });
      const { api, telnyx, baseUrl, privateKey, clock, account, store } = made;
      await api("/api/app/line/business-number", { number: "9415550177" });
      expect((await api("/api/app/line/help", { device: "iphone" })).status).toBe(200);
      // A test the owner runs from another phone (no call of ours) started a moment ago.
      await store.saveIntegrationSecret(account.tenantId, "forwarding", "check", JSON.stringify({ startedAt: clock.now().toISOString(), method: "manual", callControlId: null, code: null, choice: "every-call", autoFailed: true }));
      const dial = telnyx.calls.filter((call) => call.url.endsWith("/v2/calls")).at(-1);
      const state = (dial?.body as { client_state: string }).client_state;
      const answered = JSON.stringify({ data: { record_type: "event", event_type: "call.answered", id: "evt-help-answered-manual", occurred_at: clock.now().toISOString(), payload: { call_control_id: "v3:check-call", client_state: state } } });
      expect((await fetch(`${baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(answered, privateKey, clock.now()), body: answered })).status).toBe(200);
      const start = telnyx.calls.find((call) => call.url.endsWith("/actions/ai_assistant_start"));
      const lastTest = (start?.body as { assistant: { dynamic_variables: Record<string, string> } }).assistant.dynamic_variables.last_test;
      expect(lastTest).toMatch(/another phone/);
      expect(lastTest).not.toMatch(/is calling/);
    });

    it("Set it up with me: Otto's AI setup helper calls the owner right away with their exact code, and never loops into their own line", async () => {
      const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection", TELNYX_TEMPLATE_ASSISTANT_ID: "template-assistant" }, carriers: { "+19415550177": { name: "AT&T Mobility", type: "mobile" } } });
      const { api, dashboard, telnyx, baseUrl, privateKey, clock, account, store } = made;
      await api("/api/app/line/business-number", { number: "9415550177" });
      expect((await api("/api/app/line/help", { device: "iphone" })).status).toBe(200);
      const dial = telnyx.calls.filter((call) => call.url.endsWith("/v2/calls")).at(-1);
      expect(dial?.body).toMatchObject({ connection_id: "check-connection", from: "+15555550199" });
      const to = (dial?.body as { to: string }).to;
      expect((await dashboard()).line).toMatchObject({ helpCall: { to } });

      const state = (dial?.body as { client_state: string }).client_state;
      const answered = JSON.stringify({ data: { record_type: "event", event_type: "call.answered", id: "evt-help-answered", occurred_at: clock.now().toISOString(), payload: { call_control_id: "v3:check-call", client_state: state } } });
      expect((await fetch(`${baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(answered, privateKey, clock.now()), body: answered })).status).toBe(200);
      const created = telnyx.calls.filter((call) => call.url.endsWith("/ai/assistants") && call.method === "POST").at(-1);
      expect((created?.body as { name: string }).name).toBe("Call Otto · Setup helper");
      expect((created?.body as Record<string, unknown>).dynamic_variables_webhook_url).toBeUndefined();
      const start = telnyx.calls.find((call) => call.url.endsWith("/actions/ai_assistant_start"));
      const startBody = start?.body as { assistant: { id: string; instructions: string; dynamic_variables: Record<string, string>; tools: Array<{ type: string; webhook?: { name: string; url: string } }> }; greeting: string };
      expect(startBody.greeting).toContain("setup helper");
      // The facts are the call's variables, never guessed: the template only names them.
      expect(startBody.assistant.instructions).toContain("{{setup_steps}}");
      expect(startBody.assistant.instructions).toContain("Never invent a code");
      const vars = startBody.assistant.dynamic_variables;
      expect(vars).toMatchObject({ shop_name: "Gulf Air", picked_mode: "Otto answers every call", device: "an iPhone", carrier_family: "AT&T or T-Mobile family", business_number_last4: "0177", otto_number_digits: "9 4 1 5 5 5 0 1 2 3", last_test: "not_run: No test yet." });
      expect(vars.setup_steps).toContain("**61*19415550123**10#");
      // The code first, for both choices. Phone settings only after a test the phone picked up; the iPhone's switch
      // only after a code failed.
      expect(vars.setup_steps).toContain("For Otto answers every call, the code is **21*19415550123#");
      expect(vars.setup_steps).not.toContain("they first turn off Live Voicemail");
      expect(vars.setup_steps).not.toContain("on this iPhone they use the Call Forwarding switch");
      expect(vars.setup_steps).toContain("Only if a test says their phone answered the call itself");
      expect(vars.setup_steps).toContain("this iPhone has another way if they'd rather not type the code, or the code fails: its own Call Forwarding switch");
      // iPhone walk 12-03: the code is typed, never pasted (iOS 27 blocks a pasted forwarding code).
      expect(vars.setup_steps).toContain("type the code by hand, key by key");
      expect(vars.setup_steps).not.toMatch(/tap Paste|Copy code/);
      expect(startBody.assistant.tools.map((tool) => tool.webhook?.name ?? tool.type)).toEqual(["start_forwarding_test", "get_test_result", "email_steps", "get_open_times", "book_time", "hangup"]);
      expect(startBody.assistant.tools[0]!.webhook!.url).toMatch(/\/setup-help\/tools\/start_forwarding_test$/);

      // Missed, it forwards into the shop's own line: Otto ends it at once, and that proves forwarding works.
      const looped = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id: "evt-loop", occurred_at: clock.now().toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+19415550123", telnyx_end_user_target: "+15555550199", call_control_id: "v3:looped", assistant_id: "assistant-1" } } });
      const reply = await fetch(`${baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(looped, privateKey, clock.now()), body: looped });
      expect(((await reply.json()) as { dynamic_variables: { call_access: string } }).dynamic_variables.call_access).toBe("forwarding_check");
      expect(await store.listCalls(account.tenantId, 10)).toHaveLength(0);
      expect((await dashboard()).line.confirmedAt).toBeTruthy();
      // Not a test the owner started (and not a call to the business number): it proves forwarding works, but records
      // no choice.
      expect(await store.getIntegrationSecret(account.tenantId, "forwarding", "tested_for")).toBeNull();

      // A second setup call reuses the one setup assistant.
      expect((await api("/api/app/line/help", { device: "iphone" })).status).toBe(200);
      const again = JSON.stringify({ data: { record_type: "event", event_type: "call.answered", id: "evt-help-answered-2", occurred_at: clock.now().toISOString(), payload: { call_control_id: "v3:check-call", client_state: state } } });
      await fetch(`${baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(again, privateKey, clock.now()), body: again });
      expect(telnyx.calls.filter((call) => call.url.endsWith("/ai/assistants") && call.method === "POST" && (call.body as { name?: string }).name === "Call Otto · Setup helper")).toHaveLength(1);
    });

    describe("when the phone answers the test itself", () => {
      // Our test call reaching Otto. By default after a 10-second ring, as ring first does when it works.
      const forwarded = async (made: Awaited<ReturnType<typeof liveShop>>, id: string, rangFor = 10) => {
        made.clock.at = new Date(made.clock.at.getTime() + rangFor * 1_000);
        const init = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id, occurred_at: made.clock.now().toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+19415550123", telnyx_end_user_target: "+15555550199", call_control_id: `v3:${id}`, assistant_id: "assistant-1" } } });
        return fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(init, made.privateKey, made.clock.now()), body: init });
      };
      type Line = { mode: string; business: { plan: { on: string; forwardsAll: boolean; ringSeconds: number | null } | null; update: { clearFirst: string | null } | null }; check: { status: string }; confirmedAt: string | null };
      const line = async (made: Awaited<ReturnType<typeof liveShop>>) => ((await (await fetch(`${made.baseUrl}/api/app/dashboard`, { headers: { cookie: made.cookie } })).json()) as { line: Line }).line;

      const testedFor = async (made: Awaited<ReturnType<typeof liveShop>>) => JSON.parse(await made.store.getIntegrationSecret(made.account.tenantId, "forwarding", "tested_for") ?? "null") as { mode: string; code: string | null } | null;
      const helpDials = (made: Awaited<ReturnType<typeof liveShop>>) => made.telnyx.calls.filter((call) => call.url.endsWith("/v2/calls") && Buffer.from(String((call.body as { client_state?: string }).client_state ?? ""), "base64").toString().startsWith("setup-help:"));
      const later = (made: Awaited<ReturnType<typeof liveShop>>, seconds: number) => { made.clock.at = new Date(made.clock.at.getTime() + seconds * 1_000); };

      it("Let Otto answer every call: switches to forward-all (CSRF-checked, saved, pushed to the live assistant), shows **21, and the test passes at once", async () => {
        const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" }, carriers: { "+19415550177": { name: "AT&T Mobility", type: "mobile" } }, ringFirst: true });
        const { api, store, account, baseUrl, cookie, telnyx } = made;
        await api("/api/app/line/business-number", { number: "9415550177" });
        const forged = await fetch(`${baseUrl}/api/app/line/mode`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ mode: "always" }) });
        expect(forged.status).toBe(403);
        expect((await api("/api/app/line/mode", { mode: "after_hours" })).status).toBe(400);
        expect((await store.getConfig(account.tenantId)).operationMode).not.toBe("always");

        // Like saving settings: the live assistant's config changes too, not just the stored one.
        const assistantUpdates = () => telnyx.calls.filter((call) => call.method === "POST" && /\/v2\/ai\/assistants\/[^/]+$/.test(call.url));
        const before = assistantUpdates().length;
        expect((await api("/api/app/line/mode", { mode: "always" })).status).toBe(200);
        expect((await store.getConfig(account.tenantId)).operationMode).toBe("always");
        expect(assistantUpdates()).toHaveLength(before + 1);
        expect(await line(made)).toMatchObject({ mode: "always", business: { plan: { on: "**21*19415550123#", forwardsAll: true, ringSeconds: null }, update: null, mayForwardAll: true } });

        // Test again: with every call forwarded, our test call lands on Call Otto right away.
        await api("/api/app/line/check");
        expect((await forwarded(made, "always-check")).status).toBe(200);
        expect((await line(made)).check.status).toBe("passed");
        expect(await testedFor(made)).toMatchObject({ mode: "every-call", code: "**21*19415550123#" });
        expect((await line(made)).business).toMatchObject({ everyCallOn: true, codeApplied: true, mayForwardAll: true });

        // Back to "ring me first": turn forwarding off first, then the ring-first code. Pushed to the assistant too.
        expect((await api("/api/app/line/mode", { mode: "overflow" })).status).toBe(200);
        expect(assistantUpdates()).toHaveLength(before + 2);
        expect((await line(made)).business).toMatchObject({ plan: { on: "**61*19415550123**10#", forwardsAll: false }, update: { clearFirst: "##002#" }, everyCallOn: true, mayForwardAll: true });
        // Our own timed test proved every call on, so the card clears it first, with the code that turns every call off.
        expect((await line(made)).business).toMatchObject({ everyCallProven: true, plan: { everyCallOff: "##002#" } });

        // A passing test records what they picked when they started it, however long it took: the owner's choice is
        // the source of truth, never the timing.
        later(made, 60);
        await api("/api/app/line/check");
        later(made, 2);
        await forwarded(made, "ring-first");
        expect(await testedFor(made)).toMatchObject({ mode: "ring-first", code: "**61*19415550123**10#" });
        expect((await line(made)).business).toMatchObject({ update: null, everyCallOn: false, codeApplied: true, mayForwardAll: false });
      });

      it("'Dial this once' stays up until a test passes for the new choice", async () => {
        const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" }, carriers: { "+19415550177": { name: "AT&T Mobility", type: "mobile" } }, ringFirst: true });
        const { api } = made;
        await api("/api/app/line/business-number", { number: "9415550177" });
        await api("/api/app/line/check");
        await forwarded(made, "first-check");
        expect(await testedFor(made)).toMatchObject({ mode: "ring-first", code: "**61*19415550123**10#" });
        expect((await api("/api/app/line/mode", { mode: "always" })).status).toBe(200);
        expect((await line(made)).business).toMatchObject({ plan: { on: "**21*19415550123#" }, update: { clearFirst: null }, everyCallOn: false, mayForwardAll: true });
        // A test that never reaches Otto changes nothing.
        later(made, 60);
        await api("/api/app/line/check");
        later(made, 120);
        expect((await line(made)).check.status).toBe("not_reached");
        expect((await line(made)).business).toMatchObject({ update: { clearFirst: null }, everyCallOn: false });
        // One that passes, for every call: applied.
        await api("/api/app/line/check");
        await forwarded(made, "all-check");
        expect(await testedFor(made)).toMatchObject({ mode: "every-call", code: "**21*19415550123#" });
        expect((await line(made)).business).toMatchObject({ update: null, everyCallOn: true, codeApplied: true });
      });

      it("after-hours shops that try every call and change their mind go back to after hours", async () => {
        const made = await liveShop({ carriers: { "+19415550177": { name: "AT&T Mobility", type: "mobile" } } });
        const { api, store, account } = made;
        await api("/api/app/line/business-number", { number: "9415550177" });
        await store.saveConfig({ ...(await store.getConfig(account.tenantId)), operationMode: "after_hours" });
        // "Keep my phone ringing first" leaves after hours alone.
        expect((await api("/api/app/line/mode", { mode: "overflow" })).status).toBe(200);
        expect((await store.getConfig(account.tenantId)).operationMode).toBe("after_hours");
        expect((await api("/api/app/line/mode", { mode: "always" })).status).toBe(200);
        expect((await store.getConfig(account.tenantId)).operationMode).toBe("always");
        expect((await api("/api/app/line/mode", { mode: "overflow" })).status).toBe(200);
        expect((await store.getConfig(account.tenantId)).operationMode).toBe("after_hours");
      });

      it("changing 'Ring my phone first' after forwarding works shows the one new code to dial", async () => {
        const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" }, carriers: { "+19415550177": { name: "AT&T Mobility", type: "mobile" } }, ringFirst: true });
        const { api, baseUrl, cookie } = made;
        await api("/api/app/line/business-number", { number: "9415550177" });
        await api("/api/app/line/check");
        await forwarded(made, "ring-check");
        expect((await line(made)).business.update).toBeNull();
        const settings = await (await fetch(`${baseUrl}/api/app/settings`, { headers: { cookie } })).json() as { csrf: string; values: Record<string, string | boolean> };
        // New shops ring 10 seconds first.
        expect(settings.values.answerAfterRings).toBe("2");
        // The app sends only what changed, saying what it was (a ring time is changed only when the save names it).
        const put = (answerAfterRings: string) => fetch(`${baseUrl}/api/app/settings`, { method: "PUT", headers: { cookie, "content-type": "application/json", "x-csrf-token": settings.csrf }, body: JSON.stringify({ answerAfterRings, changedFrom: { answerAfterRings: settings.values.answerAfterRings } }) });
        expect((await put("2.25")).status).toBe(400);
        // A test started before the change records the code on screen then, never the one today's settings call for.
        later(made, 60);
        await api("/api/app/line/check");
        expect((await put("4")).status).toBe(200);
        await forwarded(made, "ring-check-old");
        expect(await testedFor(made)).toMatchObject({ mode: "ring-first", code: "**61*19415550123**10#" });
        expect((await line(made)).business).toMatchObject({ plan: { on: "**61*19415550123**25#", ringSeconds: 25 }, update: { clearFirst: null }, codeApplied: false });
        // Dialed and tested: nothing left to apply.
        later(made, 60);
        await api("/api/app/line/check");
        await forwarded(made, "ring-check-2");
        expect((await line(made)).business).toMatchObject({ update: null, codeApplied: true });
      });

      it("a new business number clears what the old one proved, so it gets the setup steps again", async () => {
        const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" }, carriers: { "+19415550177": { name: "AT&T Mobility", type: "mobile" }, "+19415550188": { name: "AT&T Mobility", type: "mobile" } } });
        const { api, store, account } = made;
        await api("/api/app/line/business-number", { number: "9415550177" });
        await api("/api/app/line/check");
        await forwarded(made, "old-number");
        expect((await line(made)).confirmedAt).toBeTruthy();
        expect(await testedFor(made)).toMatchObject({ mode: "every-call" });
        // Saving the same number again keeps it all.
        await api("/api/app/line/business-number", { number: "941-555-0177" });
        expect((await line(made)).confirmedAt).toBeTruthy();
        await api("/api/app/line/business-number", { number: "9415550188" });
        expect(await line(made)).toMatchObject({ confirmedAt: null, check: { status: "idle" }, business: { update: null, everyCallOn: false } });
        for (const key of ["confirmed_at", "check", "tested_for"]) expect(await store.getIntegrationSecret(account.tenantId, "forwarding", key)).toBeNull();
      });

      it("office lines: back to ring first keeps Otto off the business number until a ring-first test passes", async () => {
        const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection", TELNYX_TEMPLATE_ASSISTANT_ID: "template-assistant" }, carriers: { "+19415550199": { name: "Comcast Business", type: "fixed line" } } });
        const { api, store, account } = made;
        await api("/api/app/line/business-number", { number: "9415550199" });
        await api("/api/app/line/check");
        await forwarded(made, "office-all");
        expect(await testedFor(made)).toEqual(expect.objectContaining({ mode: "every-call", code: null }));
        await api("/api/app/line/mode", { mode: "overflow" });
        expect((await line(made)).business).toMatchObject({ plan: { on: null }, update: { clearFirst: null, leavingEveryCall: true }, mayForwardAll: true });
        expect(await dialsBackToOtto(store, account.tenantId, "+19415550199")).toBe(true);
        expect((await api("/api/app/line/help", { device: "other" })).status).toBe(200);
        expect(helpDials(made)).toHaveLength(0);
        later(made, 60);
        await api("/api/app/line/check");
        await forwarded(made, "office-ring");
        expect(await dialsBackToOtto(store, account.tenantId, "+19415550199")).toBe(false);
        expect((await line(made)).business).toMatchObject({ update: null, mayForwardAll: false });
      });

      it("Set it up with me skips the business number only once a test says every call is on, never for the choice alone (iPhone walk 12-03)", async () => {
        const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection", TELNYX_TEMPLATE_ASSISTANT_ID: "template-assistant" }, carriers: { "+19415550199": { name: "AT&T Mobility", type: "mobile" } } });
        const { api, store, account } = made;
        // The owner's only number is the business number, and every call is picked (the default) but never tested:
        // forwarding isn't confirmed on, so the help call goes out. Warm transfers still keep off it (dialsBackToOtto).
        await api("/api/app/line/business-number", { number: "9415550199" });
        expect((await store.getConfig(account.tenantId)).operationMode).toBe("always");
        expect((await api("/api/app/line/help", { device: "iphone" })).status).toBe(200);
        expect(helpDials(made).map((call) => (call.body as { to: string }).to)).toEqual(["+19415550199"]);
        expect(((await line(made)) as unknown as { helpCall: { outcome: string | null } | null }).helpCall).toMatchObject({ outcome: null });
        expect(await dialsBackToOtto(store, account.tenantId, "+19415550199")).toBe(true);
        // That call rang out. Then a test passes for every call: confirmed on, so the next ask is held.
        later(made, 20 * 60);
        await api("/api/app/line/check");
        await forwarded(made, "all-on");
        expect(await testedFor(made)).toMatchObject({ mode: "every-call" });
        // Back to "ring me first", no ring-first test yet: the phone may still send everything to Otto.
        await api("/api/app/line/mode", { mode: "overflow" });
        expect((await store.getConfig(account.tenantId)).operationMode).toBe("overflow");
        expect((await api("/api/app/line/help", { device: "iphone" })).status).toBe(200);
        expect(helpDials(made)).toHaveLength(1);
        expect(((await line(made)) as unknown as { helpCall: { outcome: string | null } | null }).helpCall).toMatchObject({ outcome: "looped" });
        expect(await dialsBackToOtto(store, account.tenantId, "+19415550199")).toBe(true);
        // A ring-first test passed: now the helper and urgent calls may ring it.
        later(made, 60);
        await api("/api/app/line/check");
        await forwarded(made, "ring-first-on");
        expect(await testedFor(made)).toMatchObject({ mode: "ring-first", code: "**61*19415550123**10#" });
        expect(await dialsBackToOtto(store, account.tenantId, "+19415550199")).toBe(false);
        expect((await api("/api/app/line/help", { device: "iphone" })).status).toBe(200);
        expect(helpDials(made).map((call) => (call.body as { to: string }).to)).toEqual(["+19415550199", "+19415550199"]);
      });

      it("walk 12: Otto answers every call tapped and then Ring my phone first, nothing dialed, records nothing, and Call me now still calls", async () => {
        const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection", TELNYX_TEMPLATE_ASSISTANT_ID: "template-assistant" }, carriers: { "+19415550199": { name: "AT&T Mobility", type: "mobile" } } });
        const { api, store, account } = made;
        await api("/api/app/line/business-number", { number: "9415550199" });
        // The default every call, then the other choice, then back and forth: taps comparing the two, no code dialed.
        expect((await api("/api/app/line/mode", { mode: "overflow" })).status).toBe(200);
        expect((await api("/api/app/line/mode", { mode: "always" })).status).toBe(200);
        expect((await api("/api/app/line/mode", { mode: "overflow" })).status).toBe(200);
        expect(await testedFor(made)).toBeNull();
        // No "Not tested yet for Ring my phone first" on a shop that never ran a test: no change waiting on a code.
        expect((await line(made)).business).toMatchObject({ update: null, mayForwardAll: false, superseded: false });
        expect(await dialsBackToOtto(store, account.tenantId, "+19415550199")).toBe(false);
        // Call me now calls the mobile (here the business number), never "still sends every call to Otto".
        expect((await api("/api/app/line/help", { device: "iphone" })).status).toBe(200);
        expect(helpDials(made).map((call) => (call.body as { to: string }).to)).toEqual(["+19415550199"]);
        expect(((await line(made)) as unknown as { helpCall: { outcome: string | null } | null }).helpCall).toMatchObject({ outcome: null });
      });

      it("leaving every call after the app saw its code opened: transfers and the urgent call stay off the number, but Call me now still goes out (only a test holds it)", async () => {
        const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection", TELNYX_TEMPLATE_ASSISTANT_ID: "template-assistant" }, carriers: { "+19415550199": { name: "AT&T Mobility", type: "mobile" } } });
        const { api, store, account, baseUrl, cookie } = made;
        await api("/api/app/line/business-number", { number: "9415550199" });
        const urgent = async () => ((await (await fetch(`${baseUrl}/api/app/settings`, { headers: { cookie } })).json()) as { urgentCalls: { held: boolean } }).urgentCalls;
        // Every call is picked (the default) and never tested. The urgent call keeps the rule it always had: held
        // whenever every call may be forwarding (nobody watches that call loop), and Settings says so.
        expect(await urgent()).toMatchObject({ held: true });
        // The app saw the every-call code opened (iPhone walk 12-03: iOS had blocked it). Recorded as assumed, never
        // as a test: warm transfers and the urgent call stay off the number; Call me now is not held.
        expect((await api("/api/app/line/mode", { mode: "overflow", dialed: "every-call" })).status).toBe(200);
        expect(await testedFor(made)).toMatchObject({ mode: "every-call", code: "**21*19415550123#", assumed: true });
        expect(await line(made)).toMatchObject({ confirmedAt: null, business: { plan: { on: "**61*19415550123**10#" }, update: { clearFirst: "##002#", leavingEveryCall: true }, everyCallOn: false, everyCallProven: false, mayForwardAll: true } });
        expect(await dialsBackToOtto(store, account.tenantId, "+19415550199")).toBe(true);
        expect(await urgent()).toMatchObject({ held: true });
        expect((await api("/api/app/line/help", { device: "iphone" })).status).toBe(200);
        expect(helpDials(made).map((call) => (call.body as { to: string }).to)).toEqual(["+19415550199"]);
        // Back and forth changes nothing more; a ring-first test that passes clears it all.
        later(made, 20 * 60);
        expect((await api("/api/app/line/mode", { mode: "always" })).status).toBe(200);
        expect((await api("/api/app/line/mode", { mode: "overflow" })).status).toBe(200);
        expect(await testedFor(made)).toMatchObject({ mode: "every-call" });
        await api("/api/app/line/check");
        await forwarded(made, "ring-first-after-all");
        expect(await testedFor(made)).toMatchObject({ mode: "ring-first", code: "**61*19415550123**10#" });
        expect((await line(made)).business).toMatchObject({ update: null, mayForwardAll: false });
        expect(await dialsBackToOtto(store, account.tenantId, "+19415550199")).toBe(false);
        expect(await urgent()).toMatchObject({ held: false });
      });

      it("Call me now after tapping Ring my phone first: the helper says one code, like the screen; two only once a test proved every call on", async () => {
        // The owner's mobile is not the business number here, so the helper can ring them while every call may be on.
        const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection", TELNYX_TEMPLATE_ASSISTANT_ID: "template-assistant" }, carriers: { "+19415550177": { name: "T-Mobile USA", type: "mobile" } } });
        const { api, telnyx, baseUrl, privateKey, clock } = made;
        await api("/api/app/line/business-number", { number: "9415550177" });
        const helperSteps = async (id: string) => {
          expect((await api("/api/app/line/help", { device: "iphone" })).status).toBe(200);
          const state = (helpDials(made).at(-1)!.body as { client_state: string }).client_state;
          const answered = JSON.stringify({ data: { record_type: "event", event_type: "call.answered", id, occurred_at: clock.now().toISOString(), payload: { call_control_id: "v3:check-call", client_state: state } } });
          expect((await fetch(`${baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(answered, privateKey, clock.now()), body: answered })).status).toBe(200);
          const start = telnyx.calls.filter((call) => call.url.endsWith("/actions/ai_assistant_start")).at(-1)!;
          return (start.body as { assistant: { dynamic_variables: Record<string, string> } }).assistant.dynamic_variables.setup_steps!;
        };
        // New shop on every call (the default), nothing tested, **21 dialed on this visit. They tap Ring my phone first:
        // the screen shows the ring-first code alone (no clear step), so the helper never adds a second code and a
        // second gray box.
        expect((await api("/api/app/line/mode", { mode: "overflow", dialed: "every-call" })).status).toBe(200);
        expect(await testedFor(made)).toMatchObject({ mode: "every-call", code: "**21*19415550123#" });
        expect((await line(made)).business).toMatchObject({ everyCallProven: false, update: { clearFirst: "##002#", leavingEveryCall: true } });
        const unproven = await helperSteps("evt-help-unproven");
        expect(unproven).toContain("For Ring my phone first, the code is **61*19415550123**10# (say it as:");
        expect(unproven).toContain("Only if a test then says every call is still forwarded, they dial ##002# (say it as: pound pound 0 0 2 pound) first and press Call, then the ring-first code again.");
        expect(unproven).not.toContain("so they first turn forwarding off");
        expect(unproven).not.toContain("##004# (say it as: pound pound 0 0 4 pound) and press Call");

        // Every call again, and our own timed test proves it on. Leaving it now, the screen clears it first, and the
        // helper says the same two codes in the same order.
        expect((await api("/api/app/line/mode", { mode: "always" })).status).toBe(200);
        later(made, 60);
        await api("/api/app/line/check");
        await forwarded(made, "every-call-proven", 2);
        expect(await testedFor(made)).toMatchObject({ mode: "every-call", code: "**21*19415550123#", timed: true });
        expect((await api("/api/app/line/mode", { mode: "overflow" })).status).toBe(200);
        expect((await line(made)).business).toMatchObject({ everyCallProven: true, update: { clearFirst: "##002#", leavingEveryCall: true } });
        later(made, 60);
        const proven = await helperSteps("evt-help-proven");
        expect(proven).toContain("For Ring my phone first, every call may still be on, so they first turn forwarding off: dial ##002# (say it as: pound pound 0 0 2 pound) and press Call. Then they dial the ring-first code, **61*19415550123**10#");
        expect(proven).not.toContain("Only if a test then says every call is still forwarded");
      });

      it("picking ring first before there's a code on screen records nothing", async () => {
        const made = await liveShop({ carriers: { "+19415550199": { name: "AT&T Mobility", type: "mobile" } }, ringFirst: true });
        await made.api("/api/app/line/business-number", { number: "9415550199" });
        expect(await testedFor(made)).toBeNull();
        expect((await line(made)).business).toMatchObject({ update: null, mayForwardAll: false });
      });

      it("a customer call during an open test proves forwarding reaches Otto, but never records the test's choice", async () => {
        const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" }, carriers: { "+19415550177": { name: "AT&T Mobility", type: "mobile" } }, ringFirst: true });
        const { api } = made;
        await api("/api/app/line/business-number", { number: "9415550177" });
        await api("/api/app/line/check");
        await forwarded(made, "first-ring");
        expect((await api("/api/app/line/mode", { mode: "always" })).status).toBe(200);
        later(made, 60);
        await api("/api/app/line/check");
        const init = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id: "evt-customer-during-test", occurred_at: made.clock.now().toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+19415550123", telnyx_end_user_target: "+19415550110", call_control_id: "v3:customer-during-test", assistant_id: "assistant-1" } } });
        const reply = await fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(init, made.privateKey, made.clock.now()), body: init });
        expect(((await reply.json()) as { dynamic_variables: { call_access: string } }).dynamic_variables.call_access).toBe("allowed");
        expect(await testedFor(made)).toMatchObject({ mode: "ring-first" });
        expect((await line(made)).business).toMatchObject({ update: { clearFirst: null }, everyCallOn: false });
      });

      it("changing the business number mid-test hangs up the test still ringing the old phone", async () => {
        const made = await liveShop({ env: { TELNYX_CHECK_CONNECTION_ID: "check-connection" }, carriers: { "+19415550177": { name: "AT&T Mobility", type: "mobile" }, "+19415550188": { name: "AT&T Mobility", type: "mobile" } } });
        const { api, telnyx } = made;
        await api("/api/app/line/business-number", { number: "9415550177" });
        await api("/api/app/line/check");
        const hangups = () => telnyx.calls.filter((call) => call.url.endsWith("/v2/calls/v3%3Acheck-call/actions/hangup")).length;
        expect(hangups()).toBe(0);
        await api("/api/app/line/business-number", { number: "9415550188" });
        expect(hangups()).toBe(1);
        expect(await line(made)).toMatchObject({ confirmedAt: null, check: { status: "idle" } });
      });

      describe("the setup helper's call coming back to Otto", () => {
        const env = { TELNYX_CHECK_CONNECTION_ID: "check-connection", TELNYX_TEMPLATE_ASSISTANT_ID: "template-assistant", RESEND_API_KEY: "re_synthetic", RESEND_FROM_EMAIL: "alerts@front-office.example" };
        /** Ring first picked, the owner's only number is the business number, and the helper is ringing it now. */
        async function ringing() {
          const made = await liveShop({ env, carriers: { "+19415550199": { name: "AT&T Mobility", type: "mobile" } }, ringFirst: true });
          await made.api("/api/app/line/business-number", { number: "9415550199" });
          expect((await made.api("/api/app/line/help", { device: "iphone" })).status).toBe(200);
          expect(helpDials(made).map((call) => (call.body as { to: string }).to)).toEqual(["+19415550199"]);
          const arrives = async (id: string, from: string) => {
            const init = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id, occurred_at: made.clock.now().toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+19415550123", telnyx_end_user_target: from, call_control_id: `v3:${id}`, assistant_id: "assistant-1" } } });
            const reply = await fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(init, made.privateKey, made.clock.now()), body: init });
            return ((await reply.json()) as { dynamic_variables: { call_access: string } }).dynamic_variables.call_access;
          };
          const setupCall = async () => JSON.parse(await made.store.getIntegrationSecret(made.account.tenantId, "forwarding", "setup_call") ?? "null") as { endedAt?: string; hangupCause?: string } | null;
          const hangups = () => made.telnyx.calls.filter((call) => call.url.endsWith("/v2/calls/v3%3Acheck-call/actions/hangup")).length;
          const founderEmails = () => [...made.store.notifications.values()].filter((item) => item.senderRef === "founder");
          return { ...made, arrives, setupCall, hangups, founderEmails };
        }

        it("back from our own number in seconds: still only a missed helper call (a Decline forwards as fast as forward-all). Ended, our team emails, nothing recorded", async () => {
          const made = await ringing();
          later(made, 3);
          expect(await made.arrives("help-loop", "+15555550199")).toBe("forwarding_check");
          // Ring first is picked, so it was missed or declined, not "your phone sends every call to Otto".
          expect(await made.setupCall()).toMatchObject({ hangupCause: "no_answer", outcome: "missed" });
          expect(made.hangups()).toBe(1);
          expect(await made.store.listCalls(made.account.tenantId, 10)).toHaveLength(0);
          expect(made.founderEmails()).toHaveLength(1);
          // How fast it came back never decides which code is on: no every-call record, no "dial ##002#" banner.
          expect(await testedFor(made)).toBeNull();
          expect((await line(made)).business).toMatchObject({ update: null, everyCallOn: false, mayForwardAll: false });
        });

        it("back from our own number after the phone rang: a missed call. Ended so Otto never talks to Otto, and Brock emails", async () => {
          const made = await ringing();
          later(made, 14);
          expect(await made.arrives("help-missed", "+15555550199")).toBe("forwarding_check");
          expect(await made.setupCall()).toMatchObject({ hangupCause: "no_answer" });
          expect(made.hangups()).toBe(1);
          expect(await testedFor(made)).toBeNull();
          expect((await line(made)).business).toMatchObject({ mayForwardAll: false });
          expect(made.founderEmails()).toHaveLength(1);
        });

        it("every call on and our call comes back to Otto: ended as looped (the screen says their phone sends every call to Otto), no email", async () => {
          const made = await ringing();
          // Every call got picked after the call went out: what's on decides what the screen says.
          await made.store.saveConfig({ ...await made.store.getConfig(made.account.tenantId), operationMode: "always" });
          later(made, 3);
          expect(await made.arrives("help-looped", "+15555550199")).toBe("forwarding_check");
          expect(await made.setupCall()).toMatchObject({ outcome: "looped" });
          expect(made.hangups()).toBe(1);
          expect(made.founderEmails()).toHaveLength(0);
          expect(((await line(made)) as unknown as { helpCall: { outcome: string } }).helpCall.outcome).toBe("looped");
          // Answered late (the forwarded leg): the helper never starts on Otto's own line.
          const state = (helpDials(made).at(-1)!.body as { client_state: string }).client_state;
          const answered = JSON.stringify({ data: { record_type: "event", event_type: "call.answered", id: "evt-looped-answer", occurred_at: made.clock.now().toISOString(), payload: { call_control_id: "v3:check-call", client_state: state } } });
          await fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(answered, made.privateKey, made.clock.now()), body: answered });
          expect(made.telnyx.calls.some((call) => call.url.endsWith("/actions/ai_assistant_start"))).toBe(false);
        });

        describe("Call me now goes by the latest evidence, never the saved choice alone (walk 11-30)", () => {
          /** Every call picked and proven by our own timed test; the owner's only number is the business number. */
          async function everyCallProven() {
            const made = await liveShop({ env, carriers: { "+19415550199": { name: "T-Mobile USA", type: "mobile" } } });
            await made.api("/api/app/line/business-number", { number: "9415550199" });
            await made.api("/api/app/line/check");
            await forwarded(made, "proven", 2);
            expect(await testedFor(made)).toMatchObject({ mode: "every-call", timed: true });
            return made;
          }
          const setupCall = async (made: Awaited<ReturnType<typeof liveShop>>) => JSON.parse(await made.store.getIntegrationSecret(made.account.tenantId, "forwarding", "setup_call") ?? "null") as { outcome?: string; endedAt?: string } | null;
          /** Our latest test call to the business phone was picked up by the phone itself (Live Voicemail). */
          async function phoneAnswersTest(made: Awaited<ReturnType<typeof liveShop>>) {
            later(made, 60);
            await made.api("/api/app/line/check");
            const dial = made.telnyx.calls.filter((call) => call.url.endsWith("/v2/calls") && !Buffer.from(String((call.body as { client_state?: string }).client_state ?? ""), "base64").toString().startsWith("setup-help:")).at(-1)!;
            const clientState = (dial.body as { client_state: string }).client_state;
            for (const [event, after, extra] of [["call.answered", 2, {}], ["call.machine.premium.detection.ended", 4, { result: "human_residence" }], ["call.hangup", 14, { hangup_cause: "normal_clearing" }]] as const) {
              const at = new Date(made.clock.now().getTime() + after * 1_000);
              const body = JSON.stringify({ data: { record_type: "event", event_type: event, id: `evt-${event}-${made.clock.now().getTime()}`, occurred_at: at.toISOString(), payload: { call_control_id: "v3:check-call", client_state: clientState, ...extra } } });
              await fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(body, made.privateKey, made.clock.now()), body });
            }
            later(made, 20);
          }

          it("every call proven and still the latest: refused with the looped words, no call placed", async () => {
            const made = await everyCallProven();
            expect((await made.api("/api/app/line/help", { device: "iphone" })).status).toBe(200);
            expect(helpDials(made)).toHaveLength(0);
            expect(await setupCall(made)).toMatchObject({ outcome: "looped" });
            // Ring first picked, nothing dialed since: that pass is still the latest evidence.
            expect((await made.api("/api/app/line/mode", { mode: "overflow" })).status).toBe(200);
            later(made, 120);
            await made.api("/api/app/line/help", { device: "iphone" });
            expect(helpDials(made)).toHaveLength(0);
          });

          it("ring first picked and the clear or ring-first code dialed since (the app says so): the call is placed", async () => {
            const made = await everyCallProven();
            expect((await made.api("/api/app/line/mode", { mode: "overflow" })).status).toBe(200);
            expect((await made.api("/api/app/line/help", { device: "iphone", dialed: "away" })).status).toBe(200);
            expect(helpDials(made).map((call) => (call.body as { to: string }).to)).toEqual(["+19415550199"]);
          });

          it("a later ring-first test rang the phone (it answered itself): every call isn't on, so the call is placed", async () => {
            const made = await everyCallProven();
            expect((await made.api("/api/app/line/mode", { mode: "overflow" })).status).toBe(200);
            await phoneAnswersTest(made);
            const status = (await line(made)) as unknown as { check: { status: string }; business: { everyCallOn: boolean; superseded: boolean; update: { clearFirst: string | null; leavingEveryCall: boolean } | null } };
            expect(status.check.status).toBe("you_answered");
            // The old every-call pass no longer counts anywhere: nothing to clear first, no "every call" anywhere.
            expect(status.business).toMatchObject({ everyCallOn: false, superseded: true, update: { clearFirst: null, leavingEveryCall: false } });
            expect((await made.api("/api/app/line/help", { device: "iphone" })).status).toBe(200);
            expect(helpDials(made)).toHaveLength(1);
          });

          it("every call picked again after that test (a pass, then a test that failed): nothing confirms it on, so the call is placed", async () => {
            const made = await everyCallProven();
            expect((await made.api("/api/app/line/mode", { mode: "overflow" })).status).toBe(200);
            await phoneAnswersTest(made);
            expect((await made.api("/api/app/line/mode", { mode: "always" })).status).toBe(200);
            await made.api("/api/app/line/help", { device: "iphone" });
            expect(helpDials(made).map((call) => (call.body as { to: string }).to)).toEqual(["+19415550199"]);
            expect(await setupCall(made)).not.toMatchObject({ outcome: "looped" });
            // And the old green is gone: today's every call is untested since that test rang the phone.
            expect(((await line(made)) as unknown as { business: { everyCallOn: boolean; superseded: boolean; lastTest: unknown } }).business).toMatchObject({ everyCallOn: false, superseded: true, lastTest: null });
          });
        });

        it("a test the owner starts while talking to the helper reaches Otto (busy phone): that's the test, the helper stays up", async () => {
          const made = await ringing();
          later(made, 5);
          // The owner picks up the helper, then taps Call me now; the busy phone forwards the test to Otto.
          await made.api("/api/app/line/check");
          later(made, 2);
          expect(await made.arrives("test-while-helping", "+15555550199")).toBe("forwarding_check");
          expect(await made.setupCall()).not.toHaveProperty("endedAt");
          expect(made.founderEmails()).toHaveLength(0);
          expect((await line(made)).check.status).toBe("passed");
          // A busy phone forwards at once, so this test can't show the phone rang first: ring first isn't recorded.
          expect(await testedFor(made)).toBeNull();
        });

        it("a test started just before Call me now reaches Otto: that's the test, the helper stays up", async () => {
          const made = await liveShop({ env, carriers: { "+19415550199": { name: "AT&T Mobility", type: "mobile" } }, ringFirst: true });
          await made.api("/api/app/line/business-number", { number: "9415550199" });
          await made.api("/api/app/line/check");
          later(made, 2);
          expect((await made.api("/api/app/line/help", { device: "iphone" })).status).toBe(200);
          later(made, 10);
          const init = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id: "earlier-test", occurred_at: made.clock.now().toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+19415550123", telnyx_end_user_target: "+15555550199", call_control_id: "v3:earlier-test", assistant_id: "assistant-1" } } });
          await fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(init, made.privateKey, made.clock.now()), body: init });
          const setupCall = JSON.parse(await made.store.getIntegrationSecret(made.account.tenantId, "forwarding", "setup_call") ?? "null") as Record<string, unknown>;
          expect(setupCall).not.toHaveProperty("endedAt");
          expect([...made.store.notifications.values()].filter((item) => item.senderRef === "founder")).toHaveLength(0);
        });

        it("once the owner picked up the helper, our own call arriving never hangs it up", async () => {
          const made = await ringing();
          const state = (helpDials(made).at(-1)!.body as { client_state: string }).client_state;
          const answered = JSON.stringify({ data: { record_type: "event", event_type: "call.answered", id: "evt-picked-up", occurred_at: made.clock.now().toISOString(), payload: { call_control_id: "v3:check-call", client_state: state } } });
          await fetch(`${made.baseUrl}/webhooks/telnyx`, { method: "POST", headers: signed(answered, made.privateKey, made.clock.now()), body: answered });
          later(made, 5);
          expect(await made.arrives("other-of-ours", "+15555550199")).toBe("forwarding_check");
          expect(await made.setupCall()).not.toHaveProperty("endedAt");
          expect(made.founderEmails()).toHaveLength(0);
        });

        it("a call from the business number itself is a real call: never ends the helper, never proves forwarding", async () => {
          const made = await ringing();
          later(made, 3);
          // The owner dialing their Call Otto number from that phone (or a genuine missed call showing it).
          expect(await made.arrives("owner-dials-otto", "+19415550199")).toBe("allowed");
          expect(await made.setupCall()).not.toHaveProperty("endedAt");
          expect(made.hangups()).toBe(0);
          expect((await line(made)).confirmedAt).toBeNull();
          expect(await testedFor(made)).toBeNull();
          // With our automatic test open, the same caller ID is the test coming through (some carriers show it).
          await made.api("/api/app/line/check");
          later(made, 10);
          expect(await made.arrives("check-shows-business", "+19415550199")).toBe("forwarding_check");
          expect((await line(made)).confirmedAt).toBeTruthy();
          // The helper is still on that phone (busy), so the test isn't timed and ring first isn't recorded.
          expect(await testedFor(made)).toBeNull();
        });
      });
    });

    it("only the owner can change forwarding, and a forged request without the token buys nothing", async () => {
      const { baseUrl, cookie } = await liveShop();
      const forged = await fetch(`${baseUrl}/api/app/line/check`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" });
      expect(forged.status).toBe(403);
    });
  });
});

function signed(body: string, privateKey: KeyObject, now: Date): Record<string, string> {
  const timestamp = String(Math.floor(now.getTime() / 1_000));
  return { "content-type": "application/json", "telnyx-timestamp": timestamp, "telnyx-signature-ed25519": sign(null, Buffer.from(`${timestamp}|${body}`), privateKey).toString("base64") };
}

