import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { loadEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { createRequestHandler } from "../src/http/app.js";
import { buildLabS2sPrompt } from "../src/voice/lab-s2s.js";
import { VOICE_LAB_LINE_KEY, VOICE_LAB_PROVIDER } from "../src/application/voice-lab.js";
import { PLATFORM_TENANT_ID } from "../src/ports.js";

const now = new Date("2026-12-01T15:00:00.000Z");
const LAB = "assistant-00000000-0000-4000-8000-00000000lab1";
const CALLER = "+13125550188";
let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

async function start(lab: string | undefined, options: { labLine?: boolean; routeLabTo?: string; calendar?: InMemoryCalendar; testCallers?: string; lean?: string } = {}) {
  const keys = generateKeyPairSync("ed25519");
  const rawPublicKey = (keys.publicKey.export({ type: "spki", format: "der" }) as Buffer).subarray(-32).toString("base64");
  const env = loadEnvironment({
    NODE_ENV: "production", DEMO_MODE: "false", PROVIDER_TEST_MODE: "false", LIVE_PROVIDER_PROOF_AT: "2026-11-01T00:00:00Z", PUBLIC_DEMO_TENANT_ID: "shop", PUBLIC_BASE_URL: "https://front-office.example",
    ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", SESSION_SIGNING_KEY: "session-signing-key-abcdefghijklmnopqrstuvwxyz",
    DATABASE_URL: "postgresql://synthetic", DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
    TELNYX_PUBLIC_KEY: rawPublicKey, TELNYX_ASSISTANT_ID: "shop-assistant",
    ...(lab ? { LAB_S2S_ASSISTANT: lab } : {}),
    ...(options.testCallers ? { PIPELINE_TEST_CALLERS: options.testCallers } : {}),
    ...(options.lean ? { LEAN_VOICE_TENANT_IDS: options.lean } : {}),
  });
  const store = new InMemoryStore();
  await store.saveConfig({ ...createDemoConfig("lab-shop"), paused: false, serviceAreaTerms: ["Lakeview IL", "62701"] });
  await store.saveConfig({ ...createDemoConfig("shop"), paused: false });
  // The lab shop answers as the complimentary voice lab line does in production.
  if (options.labLine !== false) await store.saveIntegrationSecret(PLATFORM_TENANT_ID, VOICE_LAB_PROVIDER, VOICE_LAB_LINE_KEY, JSON.stringify({ tenantId: "lab-shop", phoneNumber: "+13125550508", numberId: "n1", assistantId: "assistant-lab-own", previous: { connectionId: null, holderTenantId: null, holderKeys: [] }, createdAt: now.toISOString() }));
  await store.saveSubscription({ tenantId: "lab-shop", providerCustomerId: "cus_synthetic", providerSubscriptionId: "sub_synthetic", status: "comp", currentPeriodEnd: "2027-01-01T00:00:00.000Z", providerEventCreatedAt: now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString() } as never);
  await store.saveProviderRoute({ provider: "telnyx", externalId: "shop-assistant", tenantId: "shop", createdAt: now.toISOString(), updatedAt: now.toISOString() });
  if (options.routeLabTo) await store.saveProviderRoute({ provider: "telnyx", externalId: LAB, tenantId: options.routeLabTo, createdAt: now.toISOString(), updatedAt: now.toISOString() });
  server = createServer(createRequestHandler({ env, store, calendar: options.calendar ?? new InMemoryCalendar(), clock: { now: () => now }, integrations: {}, logger: () => undefined, callSummarizer: null }));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  const init = async (assistantId: string, caller = CALLER) => {
    const body = { data: { record_type: "event", event_type: "assistant.initialization", id: `evt-${randomUUID()}`, occurred_at: now.toISOString(), payload: { telnyx_end_user_target: caller, call_control_id: `v3:${randomUUID()}`, assistant_id: assistantId } } };
    const text = JSON.stringify(body);
    const timestamp = String(Math.floor(now.getTime() / 1_000));
    const response = await fetch(`http://127.0.0.1:${address.port}/webhooks/telnyx`, { method: "POST", headers: { "content-type": "application/json", "telnyx-timestamp": timestamp, "telnyx-signature-ed25519": sign(null, Buffer.from(`${timestamp}|${text}`), keys.privateKey).toString("base64") }, body: text });
    const json = await response.json() as { dynamic_variables?: Record<string, unknown>; error?: string };
    return { status: response.status, json };
  };
  return { init };
}

describe("lab speech-to-speech assistant (LAB_S2S_ASSISTANT)", () => {
  it("unset: a shop's call start has no otto_prompt and an unknown assistant is still refused", async () => {
    const { init } = await start(undefined);
    const shop = await init("shop-assistant");
    expect(shop.status).toBe(200);
    expect(shop.json.dynamic_variables).not.toHaveProperty("otto_prompt");
    expect((await init(LAB)).status).toBe(403);
  });

  it("set: only the lab assistant gets the prompt, for the recorded lab shop, with its towns and no lookups or STATE note", async () => {
    const { init } = await start(LAB);
    const shop = await init("shop-assistant");
    expect(shop.json.dynamic_variables).not.toHaveProperty("otto_prompt");
    const lab = await init(LAB);
    expect(lab.status).toBe(200);
    expect(lab.json.dynamic_variables?.tenant_id).toBe("lab-shop");
    const prompt = String(lab.json.dynamic_variables?.otto_prompt);
    expect(prompt).toContain("# The shop's towns\nLakeview IL; 62701.");
    expect(prompt).toContain("# Open times");
    expect(prompt).toContain("# Rules (hardest first)");
    expect(prompt).not.toMatch(/STATE note|check_service_area|check_availability|The office checks|get_approved_answer/);
    // The lab shop asks for an address: the lab assistant's find_address is in its rules.
    expect(prompt).toContain("find_address with their words and town, then read its say line back as a question");
  });

  it("the prompt states the prefetched times and their exact starts for book_slot", () => {
    const prompt = buildLabS2sPrompt({ ...createDemoConfig("lab-shop"), serviceAreaTerms: ["Lakeview IL"] }, { callAccess: "allowed", callerPhone: CALLER, localDate: "Tuesday, December 1, 2026", localTime: "9:00 AM", timezone: "America/Chicago", ownerName: "Dale" }, {
      openTimes: { spoken: "tomorrow at 9 AM or 1 PM", starts: ["2026-12-02T15:00:00.000Z", "2026-12-02T19:00:00.000Z"] },
      towns: ["Lakeview IL"],
    });
    expect(prompt).toContain("tomorrow at 9 AM or 1 PM\nslot_start for book_slot only, never said: 2026-12-02T15:00:00.000Z; 2026-12-02T19:00:00.000Z");
    expect(prompt).toContain("Dale will check whether they can get out there");
    expect(prompt.indexOf("# Rules (hardest first)")).toBeLessThan(prompt.indexOf("# Facts"));
  });

  it("takes only an assistant id", () => {
    expect(() => loadEnvironment({ NODE_ENV: "development", DEMO_MODE: "true", ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz-01234", LAB_S2S_ASSISTANT: "nope" })).toThrow();
  });

  it("fails closed: a shop's stored route for the lab id wins and gets no prompt", async () => {
    const { init } = await start(LAB, { routeLabTo: "shop" });
    const res = await init(LAB);
    expect(res.status).toBe(200);
    expect(res.json.dynamic_variables?.tenant_id).toBe("shop");
    expect(res.json.dynamic_variables).not.toHaveProperty("otto_prompt");
  });

  it("fails closed: with no voice lab line recorded the lab assistant is refused like any unknown one", async () => {
    const { init } = await start(LAB, { labLine: false });
    expect((await init(LAB)).status).toBe(403);
  });

  it("refuses to start when the lab id is the default assistant's", () => {
    expect(() => loadEnvironment({ NODE_ENV: "development", DEMO_MODE: "true", ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz-01234", TELNYX_ASSISTANT_ID: LAB, LAB_S2S_ASSISTANT: LAB })).toThrow(/must not be TELNYX_ASSISTANT_ID/);
  });

  it("a slow calendar that ignores cancellation: the call start answers within the budget, without times", async () => {
    class Stuck extends InMemoryCalendar {
      override async listAvailableSlots(): Promise<never> {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        return [] as never;
      }
    }
    const { init } = await start(LAB, { calendar: new Stuck() });
    const began = performance.now();
    const res = await init(LAB);
    const took = performance.now() - began;
    expect(res.status).toBe(200);
    expect(took).toBeLessThan(1_700);
    expect(String(res.json.dynamic_variables?.otto_prompt)).toContain("# Open times\nNone can be offered on this call.");
  }, 10_000);

  it("the lab's test numbers skip the daily limit on lab-assistant calls to the lab shop only", async () => {
    const OTHER = "+13125550199";
    const { init } = await start(LAB, { testCallers: CALLER });
    for (let i = 0; i < 11; i += 1) await init(LAB, CALLER);
    expect((await init(LAB, CALLER)).json.dynamic_variables?.call_access).toBe("allowed");
    // An unlisted number on the lab assistant, and the listed number on a shop's own assistant, keep the limit.
    for (let i = 0; i < 11; i += 1) await init(LAB, OTHER);
    expect((await init(LAB, OTHER)).json.dynamic_variables?.call_access).toBe("blocked_daily_limit");
    for (let i = 0; i < 11; i += 1) await init("shop-assistant", CALLER);
    expect((await init("shop-assistant", CALLER)).json.dynamic_variables?.call_access).toBe("blocked_daily_limit");
  });

  it("without LAB_S2S_ASSISTANT the listed number keeps the limit on assistant calls", async () => {
    const { init } = await start(undefined, { testCallers: CALLER });
    for (let i = 0; i < 11; i += 1) await init("shop-assistant", CALLER);
    expect((await init("shop-assistant", CALLER)).json.dynamic_variables?.call_access).toBe("blocked_daily_limit");
  });

  it("lean voice rollout: a listed shop's own assistant gets the call-start prompt; with it unset, nobody does", async () => {
    const on = await start(undefined, { lean: "shop" });
    const shop = await on.init("shop-assistant");
    expect(String(shop.json.dynamic_variables?.otto_prompt)).toContain("# Rules (hardest first)");
    expect(String(shop.json.dynamic_variables?.otto_prompt)).toContain("book_slot");
    expect(String(shop.json.dynamic_variables?.otto_prompt)).toContain("find_address with their words and town, then read its say line back as a question");
    const off = await start(undefined, { lean: "someone-else" });
    expect((await off.init("shop-assistant")).json.dynamic_variables).not.toHaveProperty("otto_prompt");
  });
});
