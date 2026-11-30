import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { demoEnvironment, loadEnvironment } from "../src/config/environment.js";
import { createDemoConfig } from "../src/domain/config.js";
import { asciiForVoice, createRequestHandler } from "../src/http/app.js";
import { toolFailure, toolLimitReached, toolSwitchedOff, withNextQuestion, type VoiceToolName } from "../src/voice/tool-results.js";
import { buildShopAssistantPayload, voiceAscii } from "../src/voice/voice-mode.js";

// Fix 6: everything the speech-to-speech voice reads is ASCII it can speak; fix 1: no tool say line is a bare
// acknowledgement, and each ends with the plan's next question when the call is known.

const S2S_ENV = { TELNYX_VOICE_MODE: "speech_to_speech", TELNYX_S2S_MODEL: "synthetic/speech-model", TELNYX_S2S_VOICE: "SyntheticVoice.One", TELNYX_S2S_BACKEND_MODEL: "synthetic/text-model" } as const;
const ASCII = /^[\x09\x0A\x0D\x20-\x7E]*$/;

describe("voiceAscii", () => {
  it("folds quotes, dashes and accents, and spells out money and degrees", () => {
    expect(voiceAscii("Mike’s Plumbing — José says “hi”")).toBe("Mike's Plumbing - Jose says \"hi\"");
    expect(voiceAscii("$89 diagnostic fee")).toBe("89 dollars diagnostic fee");
    expect(voiceAscii("$1,250.50 or $1.05")).toBe("1,250 dollars and 50 cents or 1 dollar and 5 cents");
    expect(voiceAscii("Set it to 68°F (20 ℃)")).toBe("Set it to 68 degrees F (20 degrees C)");
    expect(voiceAscii("Plain text, {{caller_phone}}.\n- rule")).toBe("Plain text, {{caller_phone}}.\n- rule");
  });

  it("a tool answer is folded whole, nested values included, and machine values are left as they are", () => {
    const answer = asciiForVoice({ status: "approved", text: "$89 — then $45/half hour", slots: [{ start: "2026-01-15T15:00:00.000Z", label: "Thu 9 AM" }], wrap_up: false });
    expect(answer).toEqual({ status: "approved", text: "89 dollars - then 45 dollars/half hour", slots: [{ start: "2026-01-15T15:00:00.000Z", label: "Thu 9 AM" }], wrap_up: false });
  });

  it("the speech-to-speech payload's greeting and variables are ASCII; the standard payload keeps the owner's text", () => {
    const config = { ...createDemoConfig("shop_ascii"), businessName: "José’s Heating & Air", greeting: "Thanks for calling José’s Heating — how can I help?" };
    const settings = { tenantIds: [], model: "synthetic/speech-model", voice: "SyntheticVoice.One", backendModel: "synthetic/text-model", defaultMode: "speech_to_speech" as const };
    const s2s = buildShopAssistantPayload(config, "https://front-office.example", { speechToSpeech: settings });
    expect(JSON.stringify(s2s.payload.dynamic_variables)).toMatch(ASCII);
    expect((s2s.payload.dynamic_variables as Record<string, string>).opening_greeting).toBe("Thanks for calling Jose's Heating - how can I help?");
    expect(String(s2s.payload.instructions)).toMatch(ASCII);
    expect(String((s2s.payload.delegation_settings as Record<string, string>).instructions)).toMatch(ASCII);
    const standard = buildShopAssistantPayload(config, "https://front-office.example", {});
    expect((standard.payload.dynamic_variables as Record<string, string>).opening_greeting).toBe(config.greeting);
  });
});

describe("owner labels folded to ASCII still find their answer", () => {
  it("the backend reads \"Cafe hours\" and \"89 dollars special\"; the lookup matches the owner's own \"Caf\u00e9 hours\" and \"$89 special\" (review fix)", async () => {
    const { approvedAnswer } = await import("../src/domain/approved-answer.js");
    const config = { ...createDemoConfig(), approvedKnowledge: [{ topic: "Caf\u00e9 hours", text: "Open weekdays." }], priceSnippets: [{ label: "$89 special", text: "$89 for the first hour." }] };
    expect(approvedAnswer(config, "answer", "Cafe hours")).toEqual({ status: "approved", text: "Open weekdays." });
    expect(approvedAnswer(config, "answer", "caf\u00e9 HOURS")).toEqual({ status: "approved", text: "Open weekdays." });
    expect(approvedAnswer(config, "price", "89 dollars special").status).toBe("approved");
    expect(approvedAnswer(config, "answer", "Hours").status).toBe("unapproved");
    // Two labels that read the same: the exact one wins, and a folded match to both is refused.
    const twin = { ...config, priceSnippets: [{ label: "$89 special", text: "A" }, { label: "89 dollars special", text: "B" }] };
    expect(approvedAnswer(twin, "price", "89 dollars special")).toEqual({ status: "approved", text: "B" });
    expect(approvedAnswer(twin, "price", "$89 special")).toEqual({ status: "approved", text: "A" });
    expect(approvedAnswer(twin, "price", "89 Dollars Special").status).toBe("approved");
    const accents = { ...config, approvedKnowledge: [{ topic: "Caf\u00e9 hours", text: "A" }, { topic: "Cafe\u0301 hours", text: "B" }] };
    expect(approvedAnswer(accents, "answer", "Cafe hours").status).toBe("unapproved");
  });
});

describe("tool say lines", () => {
  const tools: VoiceToolName[] = ["save_intake", "get_approved_answer", "check_service_area", "check_availability", "triage_call", "book_slot", "request_human", "mark_spam_call"];

  it("are never a bare acknowledgement on the speech-to-speech voice", () => {
    const s2s = { speechToSpeech: true };
    const lines = [...tools.map((tool) => toolFailure(tool, s2s).say), ...tools.map((tool) => toolLimitReached(tool, s2s).say), ...(["screenSalesCalls", "checkServiceArea", "offerTimes", "quotePrices", "answerQuestions"] as const).map((step) => toolSwitchedOff(step, s2s).say)];
    for (const say of lines) {
      expect(say, say).not.toMatch(/^(?:got it|okay|ok|alright)[.!]?$/i);
      expect(say.split(/\s+/).length, say).toBeGreaterThan(2);
      expect(say).toMatch(ASCII);
    }
  });

  it("stay as they were on the standard voice", () => {
    expect(toolFailure("save_intake").say).toBe("Got it.");
    expect(toolLimitReached("save_intake").say).toBe("Got it.");
    expect(toolSwitchedOff("checkServiceArea").say).toBe("Okay.");
  });

  it("end with the plan's next question when the call is known", () => {
    const next = 'Ask the caller next, in these words: "Is the number you\'re calling from the best callback number?"';
    const s2s = { speechToSpeech: true };
    expect(withNextQuestion(toolFailure("save_intake", s2s), next)).toMatchObject({ say: "Got it, I've noted that. Is the number you're calling from the best callback number?", next_question: next });
    expect(withNextQuestion(toolFailure("save_intake", s2s), undefined)).toEqual(toolFailure("save_intake", s2s));
  });
});

describe("over HTTP, for a speech-to-speech shop", () => {
  let server: Server | null = null;
  afterEach(async () => { if (server) await new Promise<void>((resolve) => server!.close(() => resolve())); server = null; });

  it("tool answers fold owner prices to ASCII, and a failed save names the next question", async () => {
    const toolToken = "tool-token-abcdefghijklmnopqrstuvwxyz";
    const store = new InMemoryStore();
    await store.saveConfig({ ...createDemoConfig(), priceSnippets: [{ label: "Service call", text: "$89 — the first hour" }] });
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: toolToken, PUBLIC_BASE_URL: "http://127.0.0.1:8787", ...S2S_ENV });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: { now: () => new Date("2026-01-15T08:00:00.000Z") }, integrations: {}, logger: () => undefined }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const post = async (path: string, body: Record<string, unknown>) => (await (await fetch(`http://127.0.0.1:${address.port}${path}`, { method: "POST", headers: { authorization: `Bearer ${toolToken}`, "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as Record<string, unknown>;
    await post("/tools/save-intake", { provider_call_id: "ascii-call", from_number: "+15555550110", problem_description: "Kitchen faucet drips", caller_name: "Dana Miller" });
    const price = await post("/tools/approved-answer", { provider_call_id: "ascii-call", kind: "price", key: "Service call" });
    expect(price.text).toBe("89 dollars - the first hour");
    expect(price.next_question).toBe('Ask the caller next, in these words: "Is the number you\'re calling from the best callback number?"');
    // Past the per-call budget a save gets the fixed answer, which still ends on the plan's next question.
    let failed: Record<string, unknown> = {};
    for (let index = 0; index < 9; index += 1) failed = await post("/tools/save-intake", { provider_call_id: "ascii-call", from_number: "+15555550110", problem_description: `Kitchen faucet drips ${index}` });
    expect(failed).toMatchObject({ ok: false, status: "limit_reached" });
    expect(String(failed.say)).toBe("Got it, I've noted that. Is the number you're calling from the best callback number?");
  });

  it("a failed tool's answer reads the next question and the voice mode at once, under one short budget (review round 4)", async () => {
    const toolToken = "tool-token-abcdefghijklmnopqrstuvwxyz";
    /** The call record reads slowly once `slowMs` is set (a loaded database). */
    class SlowStore extends InMemoryStore {
      slowMs = 0;
      override async getCallByProviderId(providerCallId: string) {
        if (this.slowMs) await new Promise((resolve) => setTimeout(resolve, this.slowMs));
        return super.getCallByProviderId(providerCallId);
      }
    }
    const store = new SlowStore();
    await store.saveConfig(createDemoConfig());
    // Another shop opted out of the speaking voice, so this one's voice mode is read from its call record.
    const env = demoEnvironment({ ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: toolToken, PUBLIC_BASE_URL: "http://127.0.0.1:8787", ...S2S_ENV, TELNYX_STANDARD_TENANT_IDS: "some-other-shop" });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: { now: () => new Date("2026-01-15T08:00:00.000Z") }, integrations: {}, logger: () => undefined }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const post = async (path: string, body: Record<string, unknown>) => (await (await fetch(`http://127.0.0.1:${address.port}${path}`, { method: "POST", headers: { authorization: `Bearer ${toolToken}`, "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as Record<string, unknown>;
    for (let index = 0; index < 9; index += 1) await post("/tools/save-intake", { provider_call_id: "slow-answer", from_number: "+15555550110", problem_description: `Kitchen faucet drips ${index}` });
    // Both reads now take 2 s: the answer waits for neither past one 300 ms budget (it was two 400 ms waits in a row).
    store.slowMs = 2_000;
    const started = Date.now();
    const failed = await post("/tools/save-intake", { provider_call_id: "slow-answer", from_number: "+15555550110", problem_description: "Kitchen faucet drips again" });
    const elapsed = Date.now() - started;
    expect(failed).toMatchObject({ ok: false, status: "limit_reached", say: "Got it." });
    expect(failed).not.toHaveProperty("next_question");
    expect(elapsed).toBeLessThan(700);
    store.slowMs = 0;
  });

  it("the greeting the dynamic-variables webhook returns is ASCII for a speech-to-speech shop", async () => {
    const keys = generateKeyPairSync("ed25519");
    const rawPublicKey = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
    const now = new Date("2026-11-30T17:00:00.000Z");
    const env = loadEnvironment({
      NODE_ENV: "production", DEMO_MODE: "false", PROVIDER_TEST_MODE: "false", LIVE_PROVIDER_PROOF_AT: "2026-11-01T00:00:00Z", PUBLIC_BASE_URL: "https://front-office.example",
      ADMIN_TOKEN: "admin-token-abcdefghijklmnopqrstuvwxyz", TOOL_TOKEN: "tool-token-abcdefghijklmnopqrstuvwxyz", SESSION_SIGNING_KEY: "session-signing-key-abcdefghijklmnopqrstuvwxyz",
      DATABASE_URL: "postgresql://synthetic", DATA_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"),
      TELNYX_API_KEY: "KEY_synthetic", TELNYX_PUBLIC_KEY: rawPublicKey, TELNYX_FROM_NUMBER: "+15555550199", TELNYX_ASSISTANT_ID: "demo-assistant", PUBLIC_DEMO_TENANT_ID: "demo",
      ...S2S_ENV,
    });
    const store = new InMemoryStore();
    await store.saveConfig({ ...createDemoConfig("demo"), paused: false, businessName: "José’s Heating", greeting: "Thanks for calling José’s Heating — how can I help?" });
    await store.saveProviderRoute({ provider: "telnyx", externalId: "demo-assistant", tenantId: "demo", createdAt: now.toISOString(), updatedAt: now.toISOString() });
    server = createServer(createRequestHandler({ env, store, calendar: new InMemoryCalendar(), clock: { now: () => now }, integrations: {}, logger: () => undefined }));
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    const body = JSON.stringify({ data: { record_type: "event", event_type: "assistant.initialization", id: `evt-${randomUUID()}`, occurred_at: now.toISOString(), payload: { telnyx_conversation_channel: "phone_call", telnyx_agent_target: "+15555550199", telnyx_end_user_target: "+19415550110", call_control_id: `v3:${randomUUID()}`, assistant_id: "demo-assistant" } } });
    const timestamp = String(Math.floor(now.getTime() / 1_000));
    const response = await fetch(`http://127.0.0.1:${address.port}/webhooks/telnyx`, { method: "POST", headers: { "content-type": "application/json", "telnyx-timestamp": timestamp, "telnyx-signature-ed25519": sign(null, Buffer.from(`${timestamp}|${body}`), keys.privateKey).toString("base64") }, body });
    expect(response.status).toBe(200);
    const variables = ((await response.json()) as { dynamic_variables: Record<string, string> }).dynamic_variables;
    expect(variables.opening_greeting).toBe("Thanks for calling Jose's Heating - how can I help?");
    expect(variables.business_name).toBe("Jose's Heating");
  });
});
