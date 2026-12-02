import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { loadEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { BusinessConfig, CallRecord } from "../src/domain/models.js";
import { createRequestHandler } from "../src/http/app.js";
import { CallLengthGuard } from "../src/application/call-length.js";
import { CallRecovery } from "../src/application/call-recovery.js";
import { CallService } from "../src/application/call-service.js";
import { PIPELINE_CALL_FLAG } from "../src/domain/pipeline-call.js";
import { PIPELINE_FALLBACK_GREETING, PIPELINE_FALLBACK_REASON } from "../src/application/grace-line.js";
import { PIPELINE_BACKSTOP_SECONDS, PipelineTimeBackstop } from "../src/application/pipeline-backstop.js";
import { buildPipelinePrompt, buildPipelineTools, PIPELINE_PROMPT_TARGET_CHARS } from "../src/voice/pipeline-prompt.js";
import { buildTelnyxTools } from "../src/voice/system-prompt.js";
import { PIPELINE_CALENDAR_UNAVAILABLE_MESSAGE, PIPELINE_NO_SLOTS_MESSAGE, PIPELINE_TIMES_OFF_MESSAGE } from "../src/application/call-service.js";
import { toolFailure, toolLimitReached, toolSwitchedOff, TOOL_ROUTES } from "../src/voice/tool-results.js";

const now = new Date("2026-12-01T15:00:00.000Z");
const TOKEN = "pipeline-token-abcdefghijklmnopqrstuvwxyz-0123";
const SHOP_NUMBER = "+13125550123";
const CALLER = "+13125550188";

let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

async function start(options: { token?: string | null; config?: Partial<BusinessConfig>; tenants?: string; testCallers?: string; calendar?: InMemoryCalendar; store?: InMemoryStore } = {}) {
  const keys = generateKeyPairSync("ed25519");
  const rawPublicKey = (keys.publicKey.export({ type: "spki", format: "der" }) as Buffer).subarray(-32).toString("base64");
  const env = loadEnvironment({
    NODE_ENV: "production", DEMO_MODE: "false", PROVIDER_TEST_MODE: "false", LIVE_PROVIDER_PROOF_AT: "2026-11-01T00:00:00Z", PUBLIC_DEMO_TENANT_ID: "shop", PUBLIC_BASE_URL: "https://front-office.example",
    ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", SESSION_SIGNING_KEY: "session-signing-key-abcdefghijklmnopqrstuvwxyz",
    DATABASE_URL: "postgresql://synthetic", DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
    TELNYX_PUBLIC_KEY: rawPublicKey, TELNYX_ASSISTANT_ID: "shop-assistant",
    ...(options.token === null ? {} : { PIPELINE_TOKEN: options.token ?? TOKEN }),
    PIPELINE_TENANT_IDS: options.tenants ?? "other-shop, shop",
    ...(options.testCallers === undefined ? {} : { PIPELINE_TEST_CALLERS: options.testCallers }),
  });
  const store = options.store ?? new InMemoryStore();
  await store.saveConfig({ ...createDemoConfig("shop"), paused: false, ...options.config });
  await store.saveIntegrationSecret("shop", "telnyx", "inbound_number", SHOP_NUMBER);
  await store.saveProviderRoute({ provider: "telnyx", externalId: "shop-assistant", tenantId: "shop", createdAt: now.toISOString(), updatedAt: now.toISOString() });
  server = createServer(createRequestHandler({ env, store, calendar: options.calendar ?? new InMemoryCalendar(), clock: { now: () => now }, integrations: {}, logger: () => undefined, callSummarizer: null }));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  const base = `http://127.0.0.1:${address.port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const signed = (path: string, body: unknown) => {
    const text = JSON.stringify(body);
    const timestamp = String(Math.floor(now.getTime() / 1_000));
    return fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", "telnyx-timestamp": timestamp, "telnyx-signature-ed25519": sign(null, Buffer.from(`${timestamp}|${text}`), keys.privateKey).toString("base64") }, body: text });
  };
  const signedForm = (path: string, form: Record<string, string>) => {
    const text = new URLSearchParams(form).toString();
    const timestamp = String(Math.floor(now.getTime() / 1_000));
    return fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "telnyx-timestamp": timestamp, "telnyx-signature-ed25519": sign(null, Buffer.from(`${timestamp}|${text}`), keys.privateKey).toString("base64") }, body: text });
  };
  return { store, base, post, signed, signedForm };
}

async function startCall(post: Awaited<ReturnType<typeof start>>["post"], callId = `v3:${randomUUID()}`) {
  const response = await post("/pipeline/calls/start", { call_id: callId, to: SHOP_NUMBER, from: CALLER, started_at: now.toISOString() });
  return { callId, response };
}

describe("pipeline routes are off without PIPELINE_TOKEN", () => {
  it("answers 404 exactly like any unknown path", async () => {
    const { post, base } = await start({ token: null });
    for (const path of ["/pipeline/calls/start", "/pipeline/calls/ended", "/pipeline/calls/utterance"]) {
      const response = await post(path, { call_id: "x" });
      expect(response.status).toBe(404);
      expect(((await response.json()) as { error: string }).error).toBe("Not found");
    }
    const unknown = await fetch(`${base}/nowhere`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(unknown.status).toBe(404);
  });

  it("keeps the Telnyx assistant.initialization answer unchanged", async () => {
    const off = await start({ token: null });
    const callId = `v3:${randomUUID()}`;
    const body = { data: { record_type: "event", event_type: "assistant.initialization", id: `evt-${randomUUID()}`, occurred_at: now.toISOString(), payload: { telnyx_end_user_target: CALLER, call_control_id: callId, assistant_id: "shop-assistant" } } };
    const response = await off.signed("/webhooks/telnyx", body);
    expect(response.status).toBe(200);
    const json = await response.json() as { dynamic_variables: Record<string, unknown> };
    expect(json.dynamic_variables).toMatchObject({ tenant_id: "shop", call_access: "allowed", caller_phone: CALLER, call_direction: "inbound", owner_transfer_targets: [] });
    const call = await off.store.getCallByProviderId(callId);
    expect(call?.qualityFlags).toEqual([]);
  });

  it("rejects a token that is too short or reused", () => {
    const base = { NODE_ENV: "development", DEMO_MODE: "true", ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz-01234" };
    expect(() => loadEnvironment({ ...base, PIPELINE_TOKEN: "short" })).toThrow();
    expect(() => loadEnvironment({ ...base, PIPELINE_TOKEN: base.TOOL_TOKEN })).toThrow(/distinct/);
    expect(loadEnvironment({ ...base, PIPELINE_TOKEN: "" }).PIPELINE_TOKEN).toBeUndefined();
  });
});

describe("pipeline auth", () => {
  it("refuses a missing or wrong token with 401", async () => {
    const { post } = await start();
    expect((await post("/pipeline/calls/start", { call_id: "a", to: SHOP_NUMBER, from: CALLER }, {})).status).toBe(401);
    expect((await post("/pipeline/calls/start", { call_id: "a", to: SHOP_NUMBER, from: CALLER }, { authorization: `Bearer ${TOKEN}x` })).status).toBe(401);
    expect((await post("/pipeline/calls/start", { call_id: "a", to: SHOP_NUMBER, from: CALLER }, { authorization: TOKEN })).status).toBe(401);
  });

  it("never accepts the pipeline token on webhook, admin, owner or billing routes", async () => {
    const { post, base } = await start();
    const auth = { authorization: `Bearer ${TOKEN}` };
    expect((await post("/webhooks/telnyx", { data: { event_type: "assistant.initialization", id: "e", payload: {} } }, auth)).status).toBe(401);
    expect((await post("/webhooks/stripe", {}, auth)).status).not.toBe(200);
    expect((await post("/texml/voicemail/recording", {}, auth)).status).not.toBe(200);
    const admin = await fetch(`${base}/admin/config`, { headers: auth, redirect: "manual" });
    expect(admin.status).not.toBe(200);
    const owner = await fetch(`${base}/app/api/calls`, { headers: auth, redirect: "manual" });
    expect(owner.status).not.toBe(200);
    expect((await post("/pipeline/calls/nope", {}, auth)).status).toBe(404);
  });
});

describe("POST /pipeline/calls/start", () => {
  it("finds the shop by the called number, makes the record once and returns the documented shape", async () => {
    const { post, store } = await start();
    const { callId, response } = await startCall(post);
    expect(response.status).toBe(200);
    const json = await response.json() as Record<string, unknown>;
    expect(Object.keys(json).sort()).toEqual(["business_name", "call_access", "caller_phone", "greeting", "greeting_variants", "limits", "local_date", "local_time", "prompt", "questions", "tenant_id", "timezone", "tools"]);
    expect(json).toMatchObject({ tenant_id: "shop", call_access: "allowed", caller_phone: CALLER, limits: { max_call_seconds: 420, wrap_up_after_seconds: 300 } });
    expect(String(json.prompt)).not.toContain("{{");
    const tools = json.tools as Array<{ name: string; path: string; parameters: { type: string } }>;
    expect(tools.map((tool) => tool.name)).not.toContain("hangup");
    expect(tools.every((tool) => tool.path.startsWith("/tools/") && tool.parameters.type === "object")).toBe(true);
    const call = await store.getCallByProviderId(callId);
    expect(call?.qualityFlags).toEqual([PIPELINE_CALL_FLAG]);
    const again = await startCall(post, callId);
    expect(again.response.status).toBe(200);
    expect(((await again.response.json()) as { call_access: string }).call_access).toBe("allowed");
    expect((await store.listCalls("shop", 10)).filter((item) => item.providerCallId === callId)).toHaveLength(1);
  });

  it("only takes shops on PIPELINE_TENANT_IDS (the rollout switch); unset means none", async () => {
    for (const tenants of ["other-shop", "", " , "]) {
      const { post, store } = await start({ tenants });
      const { callId, response } = await startCall(post);
      expect(response.status).toBe(404);
      expect(((await response.json()) as { error: string }).error).toBe("Unknown number");
      expect(await store.getCallByProviderId(callId)).toBeNull();
      await new Promise<void>((resolve) => server!.close(() => resolve())); server = null;
    }
  });

  it("ignores a started_at far from the server's clock", async () => {
    const { post, store } = await start();
    const callId = `v3:${randomUUID()}`;
    await post("/pipeline/calls/start", { call_id: callId, to: SHOP_NUMBER, from: CALLER, started_at: "2026-11-30T15:00:00.000Z" });
    expect((await store.getCallByProviderId(callId))?.startedAt).toBe(now.toISOString());
    const near = `v3:${randomUUID()}`;
    const recent = new Date(now.getTime() - 60_000).toISOString();
    await post("/pipeline/calls/start", { call_id: near, to: SHOP_NUMBER, from: CALLER, started_at: recent });
    expect((await store.getCallByProviderId(near))?.startedAt).toBe(recent);
  });

  it("gives two concurrent starts for one call the same answer and one record", async () => {
    const { post, store } = await start();
    const callId = `v3:${randomUUID()}`;
    const [first, second] = await Promise.all([startCall(post, callId), startCall(post, callId)]);
    expect(first.response.status).toBe(200);
    expect(second.response.status).toBe(200);
    const accesses = await Promise.all([first.response.json(), second.response.json()]) as Array<{ call_access: string }>;
    expect(accesses.map((item) => item.call_access)).toEqual(["allowed", "allowed"]);
    expect((await store.listCalls("shop", 10)).filter((item) => item.providerCallId === callId)).toHaveLength(1);
  });

  it("answers 404 for a number no shop has", async () => {
    const { post } = await start();
    const response = await post("/pipeline/calls/start", { call_id: "v3:x", to: "+13125550999", from: CALLER });
    expect(response.status).toBe(404);
  });

  it("refuses a shop that may not take calls", async () => {
    const { post, store } = await start({ config: { paused: true } });
    const { callId, response } = await startCall(post);
    expect(response.status).toBe(503);
    expect(await store.getCallByProviderId(callId)).toBeNull();
  });

  it("never takes over a call id the Telnyx assistant already has", async () => {
    const { post, signed, store } = await start();
    const callId = `v3:${randomUUID()}`;
    await signed("/webhooks/telnyx", { data: { record_type: "event", event_type: "assistant.initialization", id: `evt-${randomUUID()}`, occurred_at: now.toISOString(), payload: { telnyx_end_user_target: CALLER, call_control_id: callId, assistant_id: "shop-assistant" } } });
    expect((await startCall(post, callId)).response.status).toBe(409);
    expect((await store.getCallByProviderId(callId))?.qualityFlags).toEqual([]);
  });
});

describe("tools with the pipeline token", () => {
  const intake = (callId: string, extra: Record<string, unknown> = {}) => ({ provider_call_id: callId, problem_description: "Kitchen faucet is dripping.", caller_name: "Jamie Rivers", ...extra });

  it("works with a matching x-otto-call-id and answers with the plan's next question", async () => {
    const { post, store } = await start();
    const { callId } = await startCall(post);
    const response = await post("/tools/save-intake", intake(callId), { authorization: `Bearer ${TOKEN}`, "x-otto-call-id": callId });
    const json = await response.json() as Record<string, unknown>;
    expect(response.status).toBe(200);
    expect(json.status).toBe("saved");
    expect(typeof json.next_question === "string" || typeof json.next_step === "string").toBe(true);
    expect(json).toHaveProperty("wrap_up", false);
    // A1: the next question says what it waits for, from the plan step (the callback number check after the name).
    expect(json.next_question).toEqual(expect.stringContaining("best callback number"));
    expect(json.expects).toBe("yes_no");
    // Voice v3: the goal behind it, why, and what is known; the say line never carries a question.
    expect(json.goal).toMatchObject({ id: "callback", expects: "yes_no" });
    expect(String((json.goal as { why: string }).why)).toMatch(/reach them/);
    expect(json.known).toMatchObject({ name: "Jamie Rivers" });
    expect(Array.isArray(json.open_goals) && (json.open_goals as string[])[0] === "callback").toBe(true);
    expect((await store.getCallByProviderId(callId))?.fields.callerName).toBe("Jamie Rivers");
  });

  it("refuses a mismatched header, a missing header and a call the pipeline did not start", async () => {
    const { post, store, signed } = await start();
    const { callId } = await startCall(post);
    const other = await startCall(post);
    for (const headers of [{ authorization: `Bearer ${TOKEN}`, "x-otto-call-id": other.callId }, { authorization: `Bearer ${TOKEN}` }]) {
      const json = await (await post("/tools/save-intake", intake(callId), headers)).json() as Record<string, unknown>;
      expect(json.ok).toBe(false);
    }
    expect((await store.getCallByProviderId(callId))?.fields.callerName ?? null).toBeNull();
    const telnyxCall = `v3:${randomUUID()}`;
    await signed("/webhooks/telnyx", { data: { record_type: "event", event_type: "assistant.initialization", id: `evt-${randomUUID()}`, occurred_at: now.toISOString(), payload: { telnyx_end_user_target: CALLER, call_control_id: telnyxCall, assistant_id: "shop-assistant" } } });
    const json = await (await post("/tools/save-intake", intake(telnyxCall), { authorization: `Bearer ${TOKEN}`, "x-otto-call-id": telnyxCall })).json() as Record<string, unknown>;
    expect(json.ok).toBe(false);
    expect((await store.getCallByProviderId(telnyxCall))?.fields.callerName ?? null).toBeNull();
  });

  it("expects always names the step the next question quotes (triage with a name it has not saved)", async () => {
    const { post } = await start();
    const { callId } = await startCall(post);
    const json = await (await post("/tools/triage", { provider_call_id: callId, caller_name: "Jamie Rivers", problem_description: "Kitchen faucet is dripping." }, { authorization: `Bearer ${TOKEN}`, "x-otto-call-id": callId })).json() as Record<string, unknown>;
    expect(typeof json.next_question).toBe("string");
    expect(json.expects).toBe(String(json.next_question).includes("best callback number") ? "yes_no" : String(json.next_question).includes("name") ? "name" : json.expects);
    expect(["yes_no", "name"]).toContain(json.expects);
  });

  it("refuses a wrong token on a tool", async () => {
    const { post, store } = await start();
    const { callId } = await startCall(post);
    const json = await (await post("/tools/save-intake", intake(callId), { authorization: "Bearer wrong-token-abcdefghijklmnopqrstuvwxyz-0", "x-otto-call-id": callId })).json() as Record<string, unknown>;
    expect(json.ok).toBe(false);
    expect((await store.getCallByProviderId(callId))?.fields.callerName ?? null).toBeNull();
  });
});

describe("POST /pipeline/calls/ended", () => {
  it("finalizes once from the pipeline's history, and a repeat is harmless", async () => {
    const { post, store } = await start();
    const { callId } = await startCall(post);
    const ended = {
      call_id: callId, ended_at: new Date(now.getTime() + 90_000).toISOString(), duration_sec: 90, from: CALLER, reason: "caller_hangup",
      messages: [
        { role: "assistant", content: "Thanks for calling, how can I help?" },
        { role: "user", content: "My kitchen faucet keeps dripping." },
        { role: "assistant", content: "", tool_calls: [{ function: { name: "save_intake", arguments: JSON.stringify({ caller_name: "Jamie Rivers", problem_description: "Dripping kitchen faucet" }) } }] },
        { role: "assistant", content: "Thanks for calling. The owner will call you back soon. Bye!" },
      ],
    };
    const first = await post("/pipeline/calls/ended", ended);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true });
    const call = await store.getCallByProviderId(callId) as CallRecord;
    expect(call.endedAt).not.toBeNull();
    expect(call.fields.callerName).toBe("Jamie Rivers");
    expect(call.transcript).toContain("Caller: My kitchen faucet keeps dripping.");
    expect(call.qualityFlags).toContain(PIPELINE_CALL_FLAG);
    const tasks = await store.listCallbackTasks("shop", 100);
    const notifications = (await store.listNotifications(call.id)).length;
    const second = await post("/pipeline/calls/ended", ended);
    expect(second.status).toBe(200);
    expect((await store.listCallbackTasks("shop", 100)).length).toBe(tasks.length);
    expect((await store.listNotifications(call.id)).length).toBe(notifications);
  });

  it("a retried start keeps the answer the call was first given", async () => {
    const { post, store } = await start();
    const { callId } = await startCall(post);
    for (let index = 0; index < 12; index += 1) {
      await store.saveCall({ ...(await store.getCallByProviderId(callId))!, id: randomUUID(), providerCallId: `v3:other-${index}` });
    }
    const again = await startCall(post, callId);
    expect(((await again.response.json()) as { call_access: string }).call_access).toBe("allowed");
  });

  it("answers 409 without a pipeline call record", async () => {
    const { post } = await start();
    const response = await post("/pipeline/calls/ended", { call_id: "v3:none", ended_at: now.toISOString(), duration_sec: 5, from: CALLER, reason: "x", messages: [] });
    expect(response.status).toBe(409);
  });
});

describe("POST /pipeline/calls/utterance", () => {
  const say = (post: Awaited<ReturnType<typeof start>>["post"], callId: string, role: "user" | "assistant", text: string) =>
    post("/pipeline/calls/utterance", { call_id: callId, role, text, at: now.toISOString() }).then(async (response) => ({ status: response.status, json: await response.json() as Record<string, unknown> }));

  it("queues the owner's emergency alert once, the moment danger is described", async () => {
    const { post, store } = await start();
    const { callId } = await startCall(post);
    await say(post, callId, "assistant", "Thanks for calling, how can I help?");
    const danger = await say(post, callId, "user", "I smell gas in the kitchen.");
    expect(danger.status).toBe(200);
    expect(danger.json.emergency).toMatchObject({ severity: "life_safety" });
    expect(String((danger.json.emergency as { instruction: string }).instruction)).toMatch(/911/);
    const call = await store.getCallByProviderId(callId) as CallRecord;
    const alerts = () => store.listNotifications(call.id).then((items) => items.filter((item) => item.priority === "high" && item.channel === "sms"));
    expect((await alerts()).length).toBe(1);
    const more = await say(post, callId, "user", "The gas smell is really strong now.");
    expect(more.json.emergency).toBeUndefined();
    expect((await alerts()).length).toBe(1);
  });

  it("captures the name and address from the caller's own words, and the heard address wins over a later tool save", async () => {
    const { post, store } = await start({ config: { customQuestions: [] } });
    const { callId } = await startCall(post);
    await say(post, callId, "assistant", "Thanks for calling, how can I help?");
    await say(post, callId, "user", "My kitchen faucet keeps dripping.");
    await say(post, callId, "assistant", "Oh no. Can I get your name?");
    const named = await say(post, callId, "user", "Jamie Rivers.");
    expect(named.status).toBe(200);
    expect(typeof named.json.next_question).toBe("string");
    expect(String(named.json.next_question)).not.toMatch(/^OFFICE/);
    expect(named.json.expects).toBe("yes_no");
    // Voice v3: the utterance answer carries the goals too, the name now known.
    expect(named.json.goal).toMatchObject({ id: "callback" });
    expect(named.json.known).toMatchObject({ name: "Jamie Rivers" });
    expect((await store.getCallByProviderId(callId))?.fields.callerName).toBe("Jamie Rivers");
    await say(post, callId, "assistant", "What's the address where you need the service?");
    await say(post, callId, "user", "100 Main Street, Springfield IL.");
    expect((await store.getCallByProviderId(callId))?.fields.address).toMatch(/^100 Main Street/);
    await post("/tools/save-intake", { provider_call_id: callId, problem_description: "Dripping kitchen faucet", service_address: "1100 Main Street, Springfield IL" }, { authorization: `Bearer ${TOKEN}`, "x-otto-call-id": callId });
    expect((await store.getCallByProviderId(callId))?.fields.address).toMatch(/^100 Main Street/);
  });

  it("refuses a call that was not let in, stops when the shop stops taking calls, and answers a deleted call with 409", async () => {
    const { post, store } = await start();
    const { callId } = await startCall(post);
    for (let index = 0; index < 12; index += 1) {
      await store.saveCall({ ...(await store.getCallByProviderId(callId))!, id: randomUUID(), providerCallId: `v3:other-${index}` });
    }
    const blocked = await startCall(post);
    expect(((await blocked.response.json()) as { call_access: string }).call_access).toBe("blocked_daily_limit");
    expect((await say(post, blocked.callId, "user", "I smell gas in the kitchen.")).status).toBe(409);
    expect((await store.listNotifications((await store.getCallByProviderId(blocked.callId))!.id)).length).toBe(0);
    const tool = await (await post("/tools/save-intake", { provider_call_id: blocked.callId, problem_description: "x", caller_name: "Jamie Rivers" }, { authorization: `Bearer ${TOKEN}`, "x-otto-call-id": blocked.callId })).json() as Record<string, unknown>;
    expect(tool.ok).toBe(false);
    // Paused mid-call: no captures, no alerts.
    await say(post, callId, "assistant", "Thanks for calling, how can I help?");
    await store.saveConfig({ ...(await store.getConfig("shop")), paused: true });
    expect((await say(post, callId, "user", "I smell gas in the kitchen.")).status).toBe(503);
    const call = await store.getCallByProviderId(callId) as CallRecord;
    expect(call.emergency).toBeNull();
    expect((await store.listNotifications(call.id)).length).toBe(0);
    await store.saveConfig({ ...(await store.getConfig("shop")), paused: false });
    await store.deleteCall("shop", call.id);
    expect((await say(post, callId, "user", "hello there")).status).toBe(409);
    expect((await post("/pipeline/calls/ended", { call_id: callId, ended_at: now.toISOString(), duration_sec: 5, from: CALLER, reason: "x", messages: [] })).status).toBe(409);
  });

  it("voice v5: a routine call ends with every note saved from the caller's words, no save_intake from the talking model", async () => {
    const { post, store } = await start({ config: { customQuestions: ["Do you have any pets?"] } });
    const { callId } = await startCall(post);
    const turns: Array<["user" | "assistant", string]> = [
      ["assistant", "Thanks for calling, this is Otto. How can I help?"],
      ["user", "Hi, my kitchen faucet has a slow drip, it's not urgent."],
      ["assistant", "Oh, okay. A slow drip under the kitchen sink. Can I grab your name?"],
      ["user", "Jamie Rivers."],
      ["assistant", "Thanks, Jamie. Is the number you're calling from the best one to reach you?"],
      ["user", "Yes, this number is fine."],
      ["assistant", "Got it. And what's the address there?"],
      ["user", "100 Main Street, Springfield IL 62701."],
      ["assistant", "Okay, got it. Just so the owner knows before coming out, do you have any pets?"],
      ["user", "One small dog."],
      ["assistant", "A little dog, okay. The owner sets the visit times. What day works best for you?"],
      ["user", "Tomorrow morning works."],
      ["assistant", "Okay, I'll pass that on. Anything else?"],
      ["user", "No, that's all."],
    ];
    for (const [role, text] of turns) await say(post, callId, role, text);
    const ended = await post("/pipeline/calls/ended", {
      call_id: callId, ended_at: new Date(now.getTime() + 120_000).toISOString(), duration_sec: 120, from: CALLER, reason: "caller_hangup",
      messages: [...turns.map(([role, content]) => ({ role, content })), { role: "assistant", content: "Thanks for calling. The owner will call you back soon. Bye now." }],
    });
    expect(ended.status).toBe(200);
    const call = await store.getCallByProviderId(callId) as CallRecord;
    expect(call.fields.callerName).toBe("Jamie Rivers");
    expect(call.fields.callbackNumber).toBe(CALLER);
    expect(call.fields.address).toMatch(/^100 Main Street/);
    expect(call.fields.problemDescription).toMatch(/faucet/i);
    expect(call.fields.extraAnswers?.[0]?.answer).toMatch(/small dog/i);
    expect(call.fields.accessNotes).toMatch(/^Prefers: Tomorrow morning/);
    // No /tools/save-intake was posted in this call: every field above came from the utterance posts.
  });

  it("voice v5: a name given in passing is saved without being asked", async () => {
    const { post, store } = await start({ config: { customQuestions: [] } });
    const { callId } = await startCall(post);
    await say(post, callId, "assistant", "Thanks for calling, how can I help?");
    await say(post, callId, "user", "Hi, my name is Sam Carter and my water heater is leaking a little.");
    expect((await store.getCallByProviderId(callId))?.fields.callerName).toBe("Sam Carter");
  });

  it("voice v6: the heard address gets the area check and then the open times in the same answer, once, recorded as a tool's", async () => {
    const { post, store } = await start({ config: { customQuestions: [] } });
    const { callId } = await startCall(post);
    await say(post, callId, "assistant", "Thanks for calling, how can I help?");
    await say(post, callId, "user", "My kitchen faucet keeps dripping.");
    await say(post, callId, "assistant", "Oh no. What's the address there?");
    const heard = await say(post, callId, "user", "100 Main Street, Springfield IL 62701.");
    const lookups = heard.json.lookups as Array<{ tool: string; result: Record<string, unknown> }>;
    expect(lookups?.[0]?.tool).toBe("check_service_area");
    expect(typeof lookups[0]!.result.say).toBe("string");
    expect(lookups[0]!.result.status).toBeTruthy();
    const call = await store.getCallByProviderId(callId) as CallRecord;
    const events = await store.listToolEvents(call.id);
    expect(events.filter((event) => event.tool === "coverage.check")).toHaveLength(1);
    expect(lookups[0]!.result.status).toBe("covered");
    {
      expect(lookups[1]?.tool).toBe("check_availability");
      expect(events.filter((event) => event.tool === "calendar.availability")).toHaveLength(1);
    }
    // The next line runs neither again.
    const next = await say(post, callId, "user", "Okay.");
    expect(next.json.lookups).toBeUndefined();
    expect((await store.listToolEvents(call.id)).filter((event) => event.tool === "coverage.check" || event.tool === "calendar.availability").length).toBe(events.filter((event) => event.tool === "coverage.check" || event.tool === "calendar.availability").length);
  });

  const heardAddress = async (post: Awaited<ReturnType<typeof start>>["post"], callId: string) => {
    await say(post, callId, "assistant", "Thanks for calling, how can I help?");
    await say(post, callId, "user", "My kitchen faucet keeps dripping.");
    await say(post, callId, "assistant", "Oh no. What's the address there?");
    return say(post, callId, "user", "100 Main Street, Springfield IL 62701.");
  };
  const toolsOf = (answer: { json: Record<string, unknown> }) => ((answer.json.lookups ?? []) as Array<{ tool: string; result: Record<string, unknown> }>);
  const looks = async (store: InMemoryStore, callId: string) => (await store.listToolEvents((await store.getCallByProviderId(callId))!.id)).filter((event) => event.tool === "calendar.availability").length;

  it("review 1: a slow calendar never holds the answer past its budget; its result goes with the next answer, once", async () => {
    class SlowCalendar extends InMemoryCalendar {
      override async listAvailableSlots(...args: Parameters<InMemoryCalendar["listAvailableSlots"]>) {
        await new Promise((resolve) => setTimeout(resolve, 1_600));
        return super.listAvailableSlots(...args);
      }
    }
    const { post, store } = await start({ config: { customQuestions: [] }, calendar: new SlowCalendar() });
    const { callId } = await startCall(post);
    const began = Date.now();
    const heard = await heardAddress(post, callId);
    expect(Date.now() - began).toBeLessThan(3_000);
    expect(toolsOf(heard).map((lookup) => lookup.tool)).toEqual(["check_service_area"]);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const next = await say(post, callId, "user", "Okay.");
    expect(toolsOf(next).map((lookup) => lookup.tool)).toEqual(["check_availability"]);
    expect(typeof toolsOf(next)[0]!.result.say).toBe("string");
    expect(toolsOf(await say(post, callId, "user", "Sure.")).length).toBe(0);
    expect(await looks(store, callId)).toBe(1);
  }, 15_000);

  it("review 1: the model's own call for a lookup still running gets that result, not a second lookup", async () => {
    class SlowCalendar extends InMemoryCalendar {
      override async listAvailableSlots(...args: Parameters<InMemoryCalendar["listAvailableSlots"]>) {
        await new Promise((resolve) => setTimeout(resolve, 1_600));
        return super.listAvailableSlots(...args);
      }
    }
    const { post, store } = await start({ config: { customQuestions: [] }, calendar: new SlowCalendar() });
    const { callId } = await startCall(post);
    await heardAddress(post, callId);
    const tool = await post("/tools/check-availability", { provider_call_id: callId, window_start: now.toISOString(), window_end: new Date(now.getTime() + 86_400_000).toISOString() }, { authorization: `Bearer ${TOKEN}`, "x-otto-call-id": callId });
    expect(tool.status).toBe(200);
    expect(await looks(store, callId)).toBe(1);
    expect(toolsOf(await say(post, callId, "user", "Okay.")).length).toBe(0);  // delivered once, to the model
  }, 15_000);

  it("review 2: a real calendar failure is said once; a lookup that throws keeps the area result and is tried once more", async () => {
    const calendar = new InMemoryCalendar();
    calendar.failAvailability = true;
    const down = await start({ config: { customQuestions: [] }, calendar });
    const one = await startCall(down.post);
    const failed = toolsOf(await heardAddress(down.post, one.callId));
    expect(failed.map((lookup) => lookup.tool)).toEqual(["check_service_area", "check_availability"]);
    expect(String(failed[1]!.result.say)).toBeTruthy();
    expect(toolsOf(await say(down.post, one.callId, "user", "Okay.")).length).toBe(0);

    const flaky = await start({ config: { customQuestions: [] } });
    const write = flaky.store.addToolEvent.bind(flaky.store);
    let rejected = 0;
    vi.spyOn(flaky.store, "addToolEvent").mockImplementation(async (event) => {
      if (event.tool === "calendar.availability" && rejected < 2) { rejected += 1; throw new Error("write rejected"); }
      return write(event);
    });
    const two = await startCall(flaky.post);
    expect(toolsOf(await heardAddress(flaky.post, two.callId)).map((lookup) => lookup.tool)).toEqual(["check_service_area"]);
    expect(toolsOf(await say(flaky.post, two.callId, "user", "Okay.")).map((lookup) => lookup.tool)).toEqual(["check_availability"]);
    expect(toolsOf(await say(flaky.post, two.callId, "user", "Sure.")).length).toBe(0);
  });

  it("review 3: a shop that offers times but doesn't check its area gets open times on its own, and the prompt says so", async () => {
    const config = { customQuestions: [], callSteps: { ...createDemoConfig("shop").callSteps, checkServiceArea: false } };
    const { post, store } = await start({ config });
    const { callId, response } = await startCall(post);
    expect(String(((await response.json()) as { prompt: string }).prompt)).toMatch(/The office checks the calendar itself/);
    expect(toolsOf(await heardAddress(post, callId)).map((lookup) => lookup.tool)).toEqual(["check_availability"]);
    expect(await looks(store, callId)).toBe(1);
  });

  it("review 4: after the automatic open-times lookup the times goal stays open until a time is chosen", async () => {
    const { post, callId } = await (async () => { const started = await start({ config: { customQuestions: [] } }); const { callId } = await startCall(started.post); return { post: started.post, callId }; })();
    const heard = await heardAddress(post, callId);
    expect(toolsOf(heard).map((lookup) => lookup.tool)).toContain("check_availability");
    expect(heard.json.open_goals).toContain("times");
    expect(toolsOf(heard).find((lookup) => lookup.tool === "check_availability")!.result.open_goals).toContain("times");
  });

  it("review 5a: the lookup is on record, so a restarted server never runs it again", async () => {
    const first = await start({ config: { customQuestions: [] } });
    const { callId } = await startCall(first.post);
    expect(toolsOf(await heardAddress(first.post, callId)).map((lookup) => lookup.tool)).toContain("check_availability");
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    const again = await start({ config: { customQuestions: [] }, store: first.store });
    expect(toolsOf(await say(again.post, callId, "user", "Okay.")).length).toBe(0);
    expect(await looks(first.store, callId)).toBe(1);
  });

  it("voice v6: the allow-listed shops' greetings, by the number callers dial", async () => {
    const { post } = await start();
    const response = await post("/pipeline/greetings", {});
    expect(response.status).toBe(200);
    const json = await response.json() as { greetings: Array<{ to: string; variants: string[] }> };
    expect(json.greetings).toEqual([{ to: SHOP_NUMBER, variants: expect.arrayContaining([expect.stringMatching(/Otto/)]) }]);
    expect((await post("/pipeline/greetings", {}, { authorization: "Bearer wrong-token-abcdefghijklmnopqrstuvwxyz" })).status).toBe(401);
  });

  it("says hang up once the caller is leaving, and is refused for an unknown call", async () => {
    const { post } = await start();
    const { callId } = await startCall(post);
    await say(post, callId, "assistant", "Thanks for calling, how can I help?");
    await say(post, callId, "user", "My water heater is leaking a little.");
    const leaving = await say(post, callId, "user", "Actually I gotta go, bye.");
    expect(leaving.json.hang_up).toBe(true);
    expect((await say(post, "v3:unknown", "user", "hello")).status).toBe(409);
  });
});

describe("POST /texml/pipeline-fallback", () => {
  it("is off without PIPELINE_TOKEN, and treats the signature as /texml/voicemail does", async () => {
    const off = await start({ token: null });
    expect((await off.signedForm("/texml/pipeline-fallback", { CallSid: "v3:a", To: SHOP_NUMBER, From: CALLER })).status).toBe(404);
    await new Promise<void>((resolve) => server!.close(() => resolve())); server = null;
    const on = await start();
    const form = new URLSearchParams({ CallSid: "v3:a", To: SHOP_NUMBER, From: CALLER }).toString();
    // No signature: the same TeXML as voicemail gives, and nothing is written.
    const unsigned = await fetch(`${on.base}/texml/pipeline-fallback`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
    expect(unsigned.status).toBe(200);
    expect(await unsigned.text()).toContain(PIPELINE_FALLBACK_GREETING);
    expect(await on.store.getCallByProviderId("voicemail:v3:a")).toBeNull();
    const voicemail = await fetch(`${on.base}/texml/voicemail`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form });
    expect(voicemail.status).toBe(200);
    // A signature that does not verify is refused on both.
    for (const path of ["/texml/pipeline-fallback", "/texml/voicemail"]) {
      const bad = await fetch(`${on.base}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "telnyx-timestamp": String(Math.floor(now.getTime() / 1000)), "telnyx-signature-ed25519": Buffer.alloc(64).toString("base64") }, body: form });
      expect(bad.status).toBe(401);
    }
    // An unknown number hangs up, as voicemail does.
    expect(await (await on.signedForm("/texml/pipeline-fallback", { CallSid: "v3:b", To: "+13125550999", From: CALLER })).text()).toContain("<Hangup/>");
  });

  it("tells the caller the owner will call back, takes a message and leaves the owner a follow-up", async () => {
    const { signedForm, store } = await start();
    const response = await signedForm("/texml/pipeline-fallback", { CallSid: "v3:dropped", To: SHOP_NUMBER, From: CALLER });
    expect(response.status).toBe(200);
    const xml = await response.text();
    expect(xml).toContain(PIPELINE_FALLBACK_GREETING);
    expect(xml).toMatch(/<Record [^>]*recordingStatusCallback="https:\/\/front-office\.example\/texml\/voicemail\/recording\?t=shop&amp;s=[^"]+&amp;k=fallback"/);
    const call = await store.getCallByProviderId("voicemail:v3:dropped") as CallRecord;
    expect(call.fields.callbackNumber).toBe(CALLER);
    const task = await store.getCallbackTaskForCall(call.id);
    expect(task).toMatchObject({ status: "open", reason: PIPELINE_FALLBACK_REASON });
  });

  it("takes over a live pipeline call: one follow-up, and its later end report adds no second task or caller text", async () => {
    const { post, signedForm, store } = await start({ config: { customerSmsEnabled: true } });
    const { callId } = await startCall(post);
    for (let index = 0; index < 2; index += 1) expect((await signedForm("/texml/pipeline-fallback", { CallSid: callId, To: SHOP_NUMBER, From: CALLER })).status).toBe(200);
    const pipelineRecord = await store.getCallByProviderId(callId) as CallRecord;
    expect(pipelineRecord.endedAt).not.toBeNull();
    const ended = await post("/pipeline/calls/ended", { call_id: callId, ended_at: now.toISOString(), duration_sec: 40, from: CALLER, reason: "stream_lost", messages: [{ role: "user", content: "My kitchen faucet keeps dripping." }] });
    expect(ended.status).toBe(200);
    const tasks = (await store.listCallbackTasks("shop", 100));
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.reason).toBe(PIPELINE_FALLBACK_REASON);
    const callerTexts = [...store.notifications.values()].filter((item) => item.destinationRef.startsWith("tel:"));
    expect(callerTexts).toHaveLength(0);
    expect((await store.getCallByProviderId(callId))?.transcript).toContain("kitchen faucet");
  });

  it("leaves the message but no second follow-up when the pipeline call already ended with its own", async () => {
    const { post, signedForm, store } = await start();
    const { callId } = await startCall(post);
    await post("/pipeline/calls/ended", { call_id: callId, ended_at: now.toISOString(), duration_sec: 40, from: CALLER, reason: "x", messages: [{ role: "user", content: "My kitchen faucet keeps dripping." }] });
    expect(await store.listCallbackTasks("shop", 100)).toHaveLength(1);
    await signedForm("/texml/pipeline-fallback", { CallSid: callId, To: SHOP_NUMBER, From: CALLER });
    expect(await store.listCallbackTasks("shop", 100)).toHaveLength(1);
    expect(await store.getCallByProviderId(`voicemail:${callId}`)).not.toBeNull();
  });
});

describe("CallService.finalizeReported", () => {
  it("finishes on a retry after a failure part-way, and a repeat after success changes nothing", async () => {
    class FlakyStore extends InMemoryStore {
      failures = 1;
      override async saveCallbackTask(...args: Parameters<InMemoryStore["saveCallbackTask"]>) {
        if (this.failures-- > 0) throw new Error("synthetic outage");
        return super.saveCallbackTask(...args);
      }
    }
    const store = new FlakyStore();
    await store.saveConfig(createDemoConfig("shop"));
    const clock = { now: () => now };
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example");
    await service.recordStarted({ eventId: "pipeline-start:f1", tenantId: "shop", providerCallId: "f1", fromNumber: CALLER, startedAt: now.toISOString(), pipeline: true });
    const input = { webhookEventId: "pipeline-ended:f1", tenantId: "shop", providerCallId: "f1", fromNumber: CALLER, startedAt: now.toISOString(), endedAt: new Date(now.getTime() + 60_000).toISOString(), durationSeconds: 60, fields: { ...(await store.getCallByProviderId("f1"))!.fields, problemDescription: "Dripping faucet", callerName: "Jamie Rivers" }, transcript: "Caller: Dripping faucet", recordingUrl: null, consentState: "unknown" as const };
    await expect(service.finalizeReported(input)).rejects.toThrow("synthetic outage");
    expect((await store.getCallByProviderId("f1"))?.endedAt).toBeNull();
    const done = await service.finalizeReported(input);
    expect(done?.endedAt).not.toBeNull();
    expect(await store.getCallbackTaskForCall(done!.id)).not.toBeNull();
    expect(await service.finalizeReported(input)).toBeNull();
  });

  it("repairs a call that was closed blind before its end report came", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig("shop"));
    const later = { now: () => new Date(now.getTime() + 60 * 60_000) };
    const service = new CallService(store, new InMemoryCalendar(), later, "https://front-office.example");
    await service.recordStarted({ eventId: "pipeline-start:b1", tenantId: "shop", providerCallId: "b1", fromNumber: CALLER, startedAt: now.toISOString(), pipeline: true });
    await service.recoverStaleCalls("shop", 0);
    const fields = (await store.getCallByProviderId("b1"))!.fields;
    const repaired = await service.finalizeReported({ webhookEventId: "pipeline-ended:b1", tenantId: "shop", providerCallId: "b1", fromNumber: CALLER, startedAt: now.toISOString(), endedAt: new Date(now.getTime() + 60_000).toISOString(), durationSeconds: 60, fields: { ...fields, problemDescription: "Dripping faucet" }, transcript: "Caller: Dripping faucet", recordingUrl: null, consentState: "unknown" });
    expect(repaired?.transcript).toBe("Caller: Dripping faucet");
    expect(repaired?.qualityFlags).toContain(PIPELINE_CALL_FLAG);
  });
});

describe("summaries and the time backstop", () => {
  it("two concurrent end reports pay for one summary and finalize once", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig("shop"));
    let summaries = 0;
    const service = new CallService(store, new InMemoryCalendar(), { now: () => now }, "https://front-office.example", {
      summarizeCall: async () => { summaries += 1; await new Promise((resolve) => setTimeout(resolve, 50)); return "Dripping faucet; call back."; },
    });
    await service.recordStarted({ eventId: "pipeline-start:c1", tenantId: "shop", providerCallId: "c1", fromNumber: CALLER, startedAt: now.toISOString(), pipeline: true });
    const fields = (await store.getCallByProviderId("c1"))!.fields;
    const input = { webhookEventId: "pipeline-ended:c1", tenantId: "shop", providerCallId: "c1", fromNumber: CALLER, startedAt: now.toISOString(), endedAt: new Date(now.getTime() + 60_000).toISOString(), durationSeconds: 60, fields: { ...fields, problemDescription: "Dripping faucet" }, transcript: "Caller: Dripping faucet", recordingUrl: null, consentState: "unknown" as const };
    const results = await Promise.all([service.finalizeReported(input), service.finalizeReported(input)]);
    expect(summaries).toBe(1);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await store.listCallbackTasks("shop", 100)).toHaveLength(1);
  });

  it("hangs up a pipeline call still open past its limit through Call Control and finishes it from the record", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig("shop"));
    let clockNow = now;
    const clock = { now: () => clockNow };
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example");
    await service.recordStarted({ eventId: "pipeline-start:t1", tenantId: "shop", providerCallId: "t1", fromNumber: CALLER, startedAt: now.toISOString(), pipeline: true });
    await service.recordStarted({ eventId: "telnyx:t2", tenantId: "shop", providerCallId: "t2", fromNumber: CALLER, startedAt: now.toISOString() });
    await service.saveIntake({ tenantId: "shop", providerCallId: "t1", fromNumber: CALLER, fields: { problemDescription: "Dripping faucet", callerName: "Jamie Rivers" } });
    const hungUp: string[] = [];
    const backstop = new PipelineTimeBackstop(store, service, async (id) => { hungUp.push(id); return "sent"; }, clock, () => undefined);
    clockNow = new Date(now.getTime() + (PIPELINE_BACKSTOP_SECONDS - 5) * 1000);
    expect(await backstop.runOnce()).toEqual({ closed: 0, failed: 0 });
    clockNow = new Date(now.getTime() + (PIPELINE_BACKSTOP_SECONDS + 1) * 1000);
    expect(await backstop.runOnce()).toEqual({ closed: 1, failed: 0 });
    expect(hungUp).toEqual(["t1"]);
    const call = await store.getCallByProviderId("t1") as CallRecord;
    expect(call.endedAt).not.toBeNull();
    expect(call.fields.callerName).toBe("Jamie Rivers");
    expect(await store.getCallbackTaskForCall(call.id)).not.toBeNull();
    expect((await store.getCallByProviderId("t2"))?.endedAt).toBeNull();
    expect(await backstop.runOnce()).toEqual({ closed: 0, failed: 0 });
  });

  it("retries a hang-up that failed, and never finalizes before it", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig("shop"));
    const clock = { now: () => new Date(now.getTime() + (PIPELINE_BACKSTOP_SECONDS + 1) * 1000) };
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example");
    await service.recordStarted({ eventId: "pipeline-start:t3", tenantId: "shop", providerCallId: "t3", fromNumber: CALLER, startedAt: now.toISOString(), pipeline: true });
    let fail = true;
    const backstop = new PipelineTimeBackstop(store, service, async () => { if (fail) throw new Error("Telnyx hangup failed with HTTP 503"); return "call_ended"; }, clock, () => undefined);
    expect(await backstop.runOnce()).toEqual({ closed: 0, failed: 1 });
    expect((await store.getCallByProviderId("t3"))?.endedAt).toBeNull();
    fail = false;
    expect(await backstop.runOnce()).toEqual({ closed: 1, failed: 0 });
  });
});

describe("jobs leave pipeline calls alone", () => {
  it("the call-length guard sends nothing and recovery never asks Telnyx about them", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(createDemoConfig("shop"));
    const clock = { now: () => new Date(now.getTime() + 5 * 60_000) };
    const service = new CallService(store, new InMemoryCalendar(), clock, "https://front-office.example");
    await service.recordStarted({ eventId: "pipeline-start:p1", tenantId: "shop", providerCallId: "p1", fromNumber: CALLER, startedAt: now.toISOString(), pipeline: true });
    const sent: string[] = [];
    const guard = new CallLengthGuard(store, { addSystemMessage: async (id) => { sent.push(id); return "sent"; } }, clock, () => undefined);
    expect(await guard.runOnce()).toEqual({ sent: 0, ended: 0, failed: 0 });
    expect(sent).toEqual([]);
    const asked: string[] = [];
    const history = { callState: async (id: string) => { asked.push(id); return { status: "ended" as const, durationSeconds: 1, endedAt: now.toISOString() }; }, summary: async () => { asked.push("summary"); return null; } };
    const later = { now: () => new Date(now.getTime() + 60 * 60_000) };
    const recovery = new CallRecovery(store, service, history, later, { publicBaseUrl: "https://front-office.example", recordings: null, log: () => undefined });
    expect(await recovery.runOnce()).toEqual({ recovered: 0, waiting: 0, failed: 0 });
    const call = await store.getCallByProviderId("p1") as CallRecord;
    expect(await recovery.lastChance(call)).toBe(false);
    expect(asked).toEqual([]);
    // Long silent (35 minutes and more): only then is it closed blind, and it stays a pipeline call.
    const stale = new CallService(store, new InMemoryCalendar(), later, "https://front-office.example");
    expect(await stale.recoverStaleCalls("shop", 35 * 60_000, (item) => recovery.lastChance(item))).toBe(1);
    expect((await store.getCallByProviderId("p1"))?.qualityFlags).toContain(PIPELINE_CALL_FLAG);
  });
});

describe("buildPipelinePrompt and buildPipelineTools", () => {
  const context = { callAccess: "allowed" as const, callerPhone: CALLER, localDate: "Tuesday, December 1, 2026", localTime: "9:00 AM CST", timezone: "America/Chicago" };

  it("fills real values, states goals (not an order) and the turn shape, and stays compact for a default shop", () => {
    const prompt = buildPipelinePrompt(createDemoConfig("shop"), context);
    expect(prompt).not.toContain("{{");
    expect(prompt).toContain("Tuesday, December 1, 2026");
    expect(prompt).toMatch(/in whatever order the call gives them/);
    expect(prompt).toMatch(/React to what this caller just said/);
    expect(prompt).toMatch(/one turn in four has no question/);
    expect(prompt).toMatch(/offer exactly two as a choice/);
    expect(prompt).toMatch(/Say the callback once a call/);
    expect(prompt).not.toMatch(/in this order|4 to 18 words/);
    expect(prompt).toContain("certainly");
    expect(prompt).toMatch(/virtual assistant/);
    expect(prompt).toMatch(/911/);
    expect(prompt.length).toBeLessThanOrEqual(PIPELINE_PROMPT_TARGET_CHARS);
    // Voice v5: the talking model never saves notes, and doesn't read the address back.
    expect(prompt).not.toMatch(/save_intake/);
    expect(prompt).toMatch(/Don't read an address back/);
  });

  it("derives its tools from the Telnyx assistant's: only those a caller waits on (voice v5)", () => {
    const config = createDemoConfig("shop");
    const telnyx = buildTelnyxTools(config, "https://x.example").filter((tool) => tool.type === "webhook").map((tool) => (tool.webhook as { name: string }).name);
    const tools = buildPipelineTools(config);
    expect(tools.map((tool) => tool.name)).toEqual(telnyx.filter((name) => ["check_service_area", "check_availability", "book_slot", "get_approved_answer", "request_human"].includes(name)));
    expect(tools.map((tool) => tool.name)).not.toEqual(expect.arrayContaining(["hangup"]));
    expect(tools.some((tool) => tool.name === "save_intake")).toBe(false);
  });
});

describe("the owner's name and the voice's say lines (voice v2)", () => {
  it("start names the owner; a lookup answer carries a say line with variants in the owner's name", async () => {
    const { post, store } = await start();
    await store.saveSubscription({ tenantId: "shop", providerCustomerId: "cus_synthetic", providerSubscriptionId: "sub_synthetic", status: "active", currentPeriodEnd: "2027-01-01T00:00:00.000Z", providerEventCreatedAt: now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString() } as never);
    vi.spyOn(store, "getOwnerAccountByTenant").mockResolvedValue({ id: "acct-1", tenantId: "shop", email: "owner@example.test", displayName: "Dale Hartley", passwordHash: "", role: "owner", status: "active" } as never);
    const { callId, response } = await startCall(post);
    const json = await response.json() as Record<string, unknown>;
    expect(json, JSON.stringify(json)).toHaveProperty("owner_name", "Dale");
    expect(String(json.prompt)).toContain("The owner is Dale");
    const area = await post("/tools/check-service-area", { provider_call_id: callId, address: "100 Main Street, Springfield IL 62701" }, { authorization: `Bearer ${TOKEN}`, "x-otto-call-id": callId });
    const answer = await area.json() as Record<string, unknown>;
    expect(typeof answer.say).toBe("string");
    expect(Array.isArray(answer.say_variants)).toBe(true);
    if (answer.status !== "covered") expect(String(answer.say)).toContain("Dale");
  });

  it("leaves owner_name out when the account name is not a person's", async () => {
    const { post, store } = await start();
    await store.saveSubscription({ tenantId: "shop", providerCustomerId: "cus_synthetic", providerSubscriptionId: "sub_synthetic", status: "active", currentPeriodEnd: "2027-01-01T00:00:00.000Z", providerEventCreatedAt: now.toISOString(), createdAt: now.toISOString(), updatedAt: now.toISOString() } as never);
    vi.spyOn(store, "getOwnerAccountByTenant").mockResolvedValue({ id: "acct-2", tenantId: "shop", email: "owner@example.test", displayName: "Owner", passwordHash: "", role: "owner", status: "active" } as never);
    const { response } = await startCall(post);
    const json = await response.json() as Record<string, unknown>;
    expect(json).not.toHaveProperty("owner_name");
    expect(String(json.prompt)).toContain('Call the owner "the owner"');
  });
});

describe("voice v5: nothing sent on a pipeline call mentions save_intake", () => {
  it("the start answer (prompt, tools), lookup answers and every failure, limit and switched-off answer", async () => {
    const { post } = await start({ config: { customQuestions: ["Do you have any pets?"] } });
    const { callId, response } = await startCall(post);
    const started = await response.json() as { tools: Array<{ name: string }> };
    expect(JSON.stringify(started)).not.toMatch(/save_intake/);
    expect(started.tools.map((tool) => tool.name).sort()).toEqual(["book_slot", "check_availability", "check_service_area", "get_approved_answer", "request_human"].filter((name) => started.tools.some((tool) => tool.name === name)).sort());
    const headers = { authorization: `Bearer ${TOKEN}`, "x-otto-call-id": callId };
    const lookups = [
      ["/tools/check-availability", { provider_call_id: callId, window_start: now.toISOString(), window_end: new Date(now.getTime() + 86_400_000).toISOString() }],
      ["/tools/check-service-area", { provider_call_id: callId, address: "100 Main Street, Springfield IL 62701" }],
    ] as const;
    for (const [path, body] of lookups) expect(JSON.stringify(await (await post(path, body, headers)).json()), path).not.toMatch(/save_intake/);
    for (const message of [PIPELINE_CALENDAR_UNAVAILABLE_MESSAGE, PIPELINE_NO_SLOTS_MESSAGE, PIPELINE_TIMES_OFF_MESSAGE]) expect(message).not.toMatch(/save_intake/);
    for (const tool of Object.values(TOOL_ROUTES)) {
      if (tool === "save_intake") continue;
      expect(JSON.stringify(toolFailure(tool, { pipeline: true })), tool).not.toMatch(/save_intake/);
      expect(JSON.stringify(toolLimitReached(tool, { pipeline: true })), tool).not.toMatch(/save_intake/);
    }
    for (const step of ["screenSalesCalls", "checkServiceArea", "offerTimes", "quotePrices", "answerQuestions"] as const) {
      expect(JSON.stringify(toolSwitchedOff(step, { pipeline: true })), step).not.toMatch(/save_intake/);
    }
  });
});

describe("PIPELINE_TEST_CALLERS: the lab's test numbers skip the repeat-caller limit, only on pipeline calls to an allow-listed shop", () => {
  const OTHER = "+13125550199";
  async function fill(store: InMemoryStore, seedCallId: string) {
    const seed = (await store.getCallByProviderId(seedCallId))!;
    for (let index = 0; index < 12; index += 1) await store.saveCall({ ...seed, id: randomUUID(), providerCallId: `v3:seed-${index}-${randomUUID()}` });
  }
  const startFrom = (post: Awaited<ReturnType<typeof start>>["post"], from: string) =>
    post("/pipeline/calls/start", { call_id: `v3:${randomUUID()}`, to: SHOP_NUMBER, from, started_at: now.toISOString() }).then(async (response) => ((await response.json()) as { call_access?: string }).call_access);

  it("a listed number on a pipeline call to an allow-listed shop is let in past the limit", async () => {
    const { post, store } = await start({ testCallers: `${CALLER}, ${OTHER}` });
    const { callId } = await startCall(post);
    await fill(store, callId);
    expect(await startFrom(post, CALLER)).toBe("allowed");
  });

  it("a number not on the list is still blocked", async () => {
    const { post, store } = await start({ testCallers: OTHER });
    const { callId } = await startCall(post);
    await fill(store, callId);
    expect(await startFrom(post, CALLER)).toBe("blocked_daily_limit");
  });

  it("unset is today's behaviour", async () => {
    const { post, store } = await start();
    const { callId } = await startCall(post);
    await fill(store, callId);
    expect(await startFrom(post, CALLER)).toBe("blocked_daily_limit");
  });

  it("the same number on the Telnyx assistant (not a pipeline call) is still blocked", async () => {
    const { post, store, signed } = await start({ testCallers: CALLER });
    const { callId } = await startCall(post);
    await fill(store, callId);
    const body = { data: { record_type: "event", event_type: "assistant.initialization", id: `evt-${randomUUID()}`, occurred_at: now.toISOString(), payload: { telnyx_end_user_target: CALLER, call_control_id: `v3:${randomUUID()}`, assistant_id: "shop-assistant" } } };
    const response = await signed("/webhooks/telnyx", body);
    expect((await response.json() as { dynamic_variables: { call_access: string } }).dynamic_variables.call_access).toBe("blocked_daily_limit");
  });

  it("the same number calling a shop outside PIPELINE_TENANT_IDS is still blocked", async () => {
    // Off the allow-list a shop gets no pipeline calls at all (404), and its Telnyx-assistant calls keep the limit.
    const { post, store, signed } = await start({ testCallers: CALLER, tenants: "other-shop" });
    expect((await post("/pipeline/calls/start", { call_id: `v3:${randomUUID()}`, to: SHOP_NUMBER, from: CALLER, started_at: now.toISOString() })).status).toBe(404);
    const init = (callId: string) => signed("/webhooks/telnyx", { data: { record_type: "event", event_type: "assistant.initialization", id: `evt-${randomUUID()}`, occurred_at: now.toISOString(), payload: { telnyx_end_user_target: CALLER, call_control_id: callId, assistant_id: "shop-assistant" } } });
    const seedId = `v3:${randomUUID()}`;
    await init(seedId);
    await fill(store, seedId);
    const response = await init(`v3:${randomUUID()}`);
    expect((await response.json() as { dynamic_variables: { call_access: string } }).dynamic_variables.call_access).toBe("blocked_daily_limit");
  });

  it("rejects a malformed or overlong list at startup", () => {
    const base = {
      NODE_ENV: "production", DEMO_MODE: "false", PROVIDER_TEST_MODE: "false", LIVE_PROVIDER_PROOF_AT: "2026-11-01T00:00:00Z", PUBLIC_DEMO_TENANT_ID: "shop", PUBLIC_BASE_URL: "https://front-office.example",
      ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", SESSION_SIGNING_KEY: "session-signing-key-abcdefghijklmnopqrstuvwxyz",
      DATABASE_URL: "postgresql://synthetic", DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"), TELNYX_ASSISTANT_ID: "shop-assistant",
    };
    expect(() => loadEnvironment({ ...base, PIPELINE_TEST_CALLERS: "+13125550188, 3125550199" })).toThrow(/E\.164/);
    expect(() => loadEnvironment({ ...base, PIPELINE_TEST_CALLERS: Array.from({ length: 11 }, (_, i) => `+1312555${String(1000 + i)}`).join(",") })).toThrow(/at most 10/);
    expect(loadEnvironment({ ...base, PIPELINE_TEST_CALLERS: " +13125550188 , ,+13125550188" }).PIPELINE_TEST_CALLERS).toEqual(["+13125550188"]);
    expect(loadEnvironment(base).PIPELINE_TEST_CALLERS).toEqual([]);
  });
});
