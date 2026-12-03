import { describe, expect, it } from "vitest";
import { saveAssistantConfig } from "../src/adapters/assistant-config.js";
import { demoEnvironment } from "../src/config/environment.js";
import { LEAN_MARKER } from "../src/voice/lean-voice.js";
import { planAssistantPushes, describePush } from "../scripts/configure-telnyx.js";
import { InMemoryStore } from "../src/adapters/in-memory.js";
import { createDemoConfig } from "../src/domain/config.js";
import { buildLabS2sPrompt } from "../src/voice/lab-s2s.js";
import { leanTools as leanToolsRaw, buildLeanAssistantPayload, isLeanVoiceTenant, leanToolNames, leanVoiceSettings, LEAN_VOICE_DEFAULT_MODEL } from "../src/voice/lean-voice.js";
import { buildTelnyxAssistantUpdate } from "../src/voice/system-prompt.js";
import { DEFAULT_OTTO_VOICE, telnyxVoiceFor } from "../src/voice/otto-voices.js";

const BASE = "https://front-office.example";
// The lean voice's default (Dec 2): Tessa, Brock's pick, unless the shop picked another "Otto's voice".
const TESSA = telnyxVoiceFor(DEFAULT_OTTO_VOICE);
const stamp = "2026-12-02T00:00:00.000Z";
const names = (tools: unknown) => (tools as Array<Record<string, unknown>>).map((tool) => tool.type === "webhook" ? String((tool.webhook as { name: string }).name) : String(tool.type));
const speechToSpeechAssistant = { model: "openai/gpt-live-1", delegation_settings: { enabled: true, model: "zai-org/GLM-5.3-Flash" }, websocket_settings: { enabled: true }, post_conversation_settings: { enabled: true }, voice_settings: { voice: "OpenAILive.marin" }, instructions: "x".repeat(3000), tools: [{ type: "webhook", webhook: { name: "save_intake" } }] };

const leanToolsFor = (config: ReturnType<typeof createDemoConfig>) => leanToolsRaw(config, BASE);

describe("lean voice rollout (LEAN_VOICE_TENANT_IDS)", () => {
  it("is off unless listed; '*' is every shop", () => {
    expect(isLeanVoiceTenant(leanVoiceSettings({}), "shop")).toBe(false);
    expect(isLeanVoiceTenant(leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "a, shop" }), "shop")).toBe(true);
    expect(isLeanVoiceTenant(leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "a" }), "shop")).toBe(false);
    expect(isLeanVoiceTenant(leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "*" }), "anything")).toBe(true);
    expect(leanVoiceSettings({})).toMatchObject({ model: LEAN_VOICE_DEFAULT_MODEL, voice: TESSA });
  });

  it("the payload: text model, delegation off, call-start prompt, lean tools; the shop's greeting, recording and telephony kept", () => {
    const config = createDemoConfig("shop");
    const standard = buildTelnyxAssistantUpdate(config, BASE);
    const lean = buildLeanAssistantPayload(config, BASE, leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "shop" }), speechToSpeechAssistant);
    expect(lean).toMatchObject({ model: LEAN_VOICE_DEFAULT_MODEL, delegation_settings: { enabled: false }, instructions: "{{otto_prompt}}", greeting: standard.greeting, telephony_settings: standard.telephony_settings, websocket_settings: { enabled: false }, post_conversation_settings: { enabled: false } });
    expect((lean.voice_settings as { voice: string }).voice).toBe(TESSA);
    const tools = names(lean.tools);
    expect(tools).toEqual(expect.arrayContaining(["book_slot", "triage_call", "save_intake", "hangup"]));
    expect(tools).not.toContain("check_service_area");
    expect(tools).not.toContain("check_availability");
    // Every tool the shop has today, minus the two lookups, plus find_address (the shop asks for an address).
    expect([...names(standard.tools).filter((name) => !["check_service_area", "check_availability"].includes(name)), "find_address"].sort()).toEqual([...tools].sort());
    expect((lean.dynamic_variables as Record<string, unknown>).opening_greeting).toBe((standard.dynamic_variables as Record<string, unknown>).opening_greeting);
  });

  it("the caller can't cut into the greeting on the lean voice; the rest of the turn-taking is the standard payload's, and a rollback puts it back", () => {
    const config = createDemoConfig("shop");
    const standard = buildTelnyxAssistantUpdate(config, BASE);
    const lean = buildLeanAssistantPayload(config, BASE, leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "shop" }), null);
    expect(lean.interruption_settings).toEqual({ ...(standard.interruption_settings as Record<string, unknown>), disable_greeting_interruption: true });
    expect((standard.interruption_settings as { disable_greeting_interruption: boolean }).disable_greeting_interruption).toBe(false);
  });

  it("configure-telnyx plans the listed shop lean with a before/after, everyone else as today, and never blind", async () => {
    const store = new InMemoryStore();
    for (const tenantId of ["demo", "shop_a", "shop_b"]) {
      await store.saveConfig({ ...createDemoConfig(tenantId), paused: false });
      if (tenantId !== "demo") await store.saveProviderRoute({ provider: "telnyx", externalId: `assistant-${tenantId}`, tenantId, createdAt: stamp, updatedAt: stamp });
    }
    const lean = leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "shop_a" });
    const pushes = await planAssistantPushes({ store, defaultTenantId: "demo", demoAssistantId: "assistant-demo", publicBaseUrl: BASE, lean, readAssistant: async () => speechToSpeechAssistant });
    expect(pushes.map((push) => [push.tenantId, push.mode ?? "standard"])).toEqual([["demo", "standard"], ["shop_a", "lean"], ["shop_b", "standard"]]);
    const described = describePush(pushes[1]!);
    expect(described.now).toMatchObject({ model: "openai/gpt-live-1", delegation: true });
    expect(described.after).toMatchObject({ model: LEAN_VOICE_DEFAULT_MODEL, delegation: false, voice: TESSA });
    const unset = await planAssistantPushes({ store, defaultTenantId: "demo", demoAssistantId: "assistant-demo", publicBaseUrl: BASE, readAssistant: async () => ({}) });
    expect(unset.every((push) => push.mode !== "lean")).toBe(true);
    const blind = await planAssistantPushes({ store, defaultTenantId: "demo", demoAssistantId: "assistant-demo", publicBaseUrl: BASE, lean });
    expect(blind.find((push) => push.tenantId === "shop_a")?.error).toMatch(/read/);
  });

  it("the call-start prompt for a lean shop names only tools it has, and the Dec 2 call rules", () => {
    const config = createDemoConfig("shop");
    const prompt = buildLabS2sPrompt(config, { callAccess: "allowed", callerPhone: "+13125550188", localDate: "Wednesday, December 2, 2026", localTime: "9:00 AM", timezone: "America/Chicago" }, { openTimes: null, towns: ["Springfield IL"] }, leanToolNames(config, BASE));
    // Diet (Brock, "too slow"): the same behaviours in about half the words; the hardest rules first.
    expect(prompt.length).toBeLessThanOrEqual(6500);
    expect(prompt).toContain("# Rules (hardest first)");
    expect(prompt).toContain('then "Thanks for calling, bye now." with save_intake and hangup.');
    expect(prompt).toContain("save_intake once per call, with the full intake, in the same reply as your goodbye line and hangup; if its result comes back first, the next thing is hangup, with no words. Never mention saving.");
    // The hardest rules first: hangup with the goodbye, "Anything else" once, no booking or saving out of turn.
    expect(prompt).toContain('# Rules (hardest first)\n1. After your goodbye the call is over');
    expect(prompt).toContain("At most two sentences and thirty words, one question at most, and it comes last. Periods or question marks; calm, never excited.");
    expect(prompt).toContain('Every number in words, never digits ("nine tomorrow morning"). The voice reads digits one by one.');
    // Two lab calls (Dec 2): the address asked in one breath, a restart replaces the first try, read back as a question.
    expect(prompt).toContain(`The address: "What's the street address and town?" (one breath, no comma). Read it back as a question in its own reply, then wait: "That's one hundred Main Street in Lakeview Springs, right?" Go on after a yes; take a correction and confirm it again. A restart ("100" then "100 Main Street") replaces the first try; never join them. House numbers as said: one hundred, four eighty, eleven hundred.`);
    expect(prompt).not.toMatch(/, with the town\?/);
    expect(prompt).toContain(`"Once you're outside, what's the street address and town?"`);
    expect(prompt).toContain('Nothing booked: talk about the visit only as "The owner will call you to confirm the time.", never "see you then" or "you\'re booked".');
    expect(prompt).toContain('"The owner will give you a call back." at most once, only when nothing is booked or something needs the owner.');
    expect(prompt).toContain('"Anything else for the owner?" once per call, never again in any words. After it, answer what they say, then close.');
    // A correction after the goodbye: a few words and hangup, no new booking (the example shows it).
    expect(prompt).toContain("Otto: Forty-four Birch Lane, got it. Bye now. (calls hangup)");
    expect(prompt).toContain("React in a few words, then one move. Wait for the answer to your last question before asking a new one; never ask for what they said. One clarification per item, then take it as unknown and move on.");
    // An urgent or gas call never closes without where they are and a callback number (coordinator on #174).
    expect(prompt).toContain("Urgent: no goodbye or hangup (and never a silent hangup) until you have the address and a number that reaches them, unless they refuse, must go or go quiet. Never ask for an address or a number and say goodbye in one reply.");
    expect(prompt).toContain("Right after you ask their name, the answer is a name, even if it sounds like a place.");
    expect(prompt).toContain('1. After your goodbye the call is over: every reply calls hangup in that same reply. Anything new they say then: a few words, "Bye now." and call hangup, all in one reply. Just "no", "okay", "thanks" or "bye": say only "Bye now." and call hangup. The one exception: a new hazard (water, sewage, gas, smoke, fire, no heat) gets triage_call; if it comes back urgent, emergency or life_safety, say its leave-now line or tip first, then ask for the address and a number you lack, one per reply with no goodbye, then "Bye now." and call hangup.');
    expect(prompt).toContain('# Before every reply, check\n1. "Bye" anywhere in this reply, or said goodbye already? Then call hangup in this same reply, every time, and book nothing. Only exception: rule 1\'s new hazard; ask for what\'s missing first, with no goodbye.\n2. Asked "Anything else" already? Never again, in any words.');
    expect(prompt).toContain("Otto: The owner can go over that when they call, so that's the slow drip");
    expect(prompt).toContain('Whether this number is the best one to reach them. If not: "What\'s the best number?" once.');
    expect(prompt).toContain('Unclear town: "Sorry, which town was that?" once.');
    expect(prompt).toContain("one recap of twenty words or fewer");
    expect(prompt).toContain('Say its spoken_tip as is, nothing else from it. If urgent: no times; once you have the address and a number: "The owner will call you as soon as possible. Thanks for calling, bye now." and hangup.');
    expect(prompt).toContain('say only: "Please leave the building now and call nine one one or the gas company from outside." Then, one per reply: "Once you\'re outside, what\'s the street address and town?", then "Is this number the best one to reach you?", then "The owner will call you right away. Bye now." and hangup. Must go or quiet: that line at once.');
    expect(prompt).toContain('"Mark it urgent": triage_call with urgent_requested true. Only if it comes back urgent: "I\'ve flagged it urgent for the owner." once; again: "It\'s flagged urgent."');
    expect(prompt).toContain('Their whole turn is your own greeting echoed back: say nothing. Anything more: answer the rest.');
    expect(prompt).toContain('Quiet: "Are you still there?" once. Trailing off: wait.');
    expect(prompt).toContain("Ha, you got me, I'm the shop's virtual assistant");
    expect(prompt).toContain("triage_call: their words, severity (routine, urgent or emergency) for what's happening now (past or fixed: routine unless back), short reason.");
    expect(prompt).toContain("book_slot, triage_call, find_address: no words before; speak once the result is back. save_intake goes with your goodbye line; after its result, call hangup with no words.");
    expect(prompt).not.toMatch(/same question twice|once more/);
    const triage = leanToolsFor(config).find((tool: any) => tool.webhook?.name === "triage_call") as any;
    expect(triage.webhook.body_parameters.properties.urgent_requested).toMatchObject({ type: "boolean" });
    // Codex on #174: the voice model judges severity; the server takes the higher of that and the keywords.
    expect(triage.webhook.body_parameters.properties.severity).toMatchObject({ type: "string", enum: ["routine", "urgent", "emergency"] });
    expect(triage.webhook.body_parameters.properties.reason).toMatchObject({ type: "string" });
    const noAddressShop = buildLabS2sPrompt({ ...config, callSteps: { ...config.callSteps, askAddress: false } }, { callAccess: "allowed", callerPhone: "+13125550188", localDate: "x", localTime: "y", timezone: "America/Chicago" }, { openTimes: null, towns: [] });
    expect(noAddressShop).toContain("where they are (a town plus a street or landmark)");
    expect(noAddressShop).toContain("Caller: Off Maple Road in Lakeview.");
    expect(noAddressShop).toContain('"Once you\'re outside, where are you?"');
    const one = buildLabS2sPrompt(config, { callAccess: "allowed", callerPhone: "+13125550188", localDate: "x", localTime: "y", timezone: "America/Chicago" }, { openTimes: { spoken: "Thursday at 9:00 AM", starts: ["2026-12-03T15:00:00.000Z"] }, towns: [] });
    expect(one).toContain("offer the open times: the one when there's one, two as a choice when there are two or more");
    expect(one).toContain('book_slot with its slot_start and the full address; "You\'re booked for <time>." only if it says confirmed, else "I\'ve put in the request, and the owner will call you to confirm the time."');
    expect(one).toContain('book_slot only right after they say yes ("yes", "that works") to one exact time you named; any other answer is not a yes. Once per call, never after the goodbye. Call it with no words, and say "You\'re booked" only if it answers confirmed.');
    // A named owner keeps the capital mid-sentence (it once came out "and dale will call you").
    const named = buildLabS2sPrompt(config, { callAccess: "allowed", callerPhone: "+13125550188", localDate: "x", localTime: "y", timezone: "America/Chicago", ownerName: "Dale" }, { openTimes: { spoken: "Thursday at 9:00 AM", starts: ["2026-12-03T15:00:00.000Z"] }, towns: [] });
    expect(named).toContain("I've put in the request for nine tomorrow, and Dale will call you to confirm the time.");
    expect(named).not.toContain("dale will");
    expect(named).toContain('if their words fit one, ask "Does nine tomorrow work?" first. book_slot with its slot_start and the full address;');
    const noAddress = buildLabS2sPrompt({ ...config, callSteps: { ...config.callSteps, askAddress: false } }, { callAccess: "allowed", callerPhone: "+13125550188", localDate: "x", localTime: "y", timezone: "America/Chicago" }, { openTimes: null, towns: [] });
    expect(noAddress).not.toMatch(/address|which town|Birch Lane|street and town/);
    expect(noAddress).toContain("One clarification per item, then take it as unknown and move on.");
    expect(prompt).not.toMatch(/check_service_area|check_availability|STATE note/);
    const labOnly = buildLabS2sPrompt(config, { callAccess: "allowed", callerPhone: "+13125550188", localDate: "x", localTime: "y", timezone: "America/Chicago" }, { openTimes: null, towns: [] });
    expect(labOnly).not.toMatch(/save_intake|get_approved_answer/);
  });
});

describe("review fixes (Dec 2)", () => {
  it("--only needs a tenant id: missing, empty or another flag is refused", async () => {
    const { parseOnlyArg } = await import("../scripts/configure-telnyx.js");
    expect(parseOnlyArg(["node", "x", "--apply"])).toBeUndefined();
    expect(parseOnlyArg(["node", "x", "--only", "shop_a", "--apply"])).toBe("shop_a");
    expect(() => parseOnlyArg(["node", "x", "--apply", "--only"])).toThrow(/needs a tenant id/);
    expect(() => parseOnlyArg(["node", "x", "--only", "", "--apply"])).toThrow(/needs a tenant id/);
    expect(() => parseOnlyArg(["node", "x", "--only", "--apply"])).toThrow(/needs a tenant id/);
  });

  it("the transfer recording notice is said exactly as the shop's own prompt says it, when its calls aren't recorded", () => {
    const notice = /- Right before invoking the transfer tool, say exactly: "Connecting you now\. Calls may be recorded\." Never earlier\./;
    for (const recordingDisclosure of ["", "This call may be recorded for quality."]) {
      const config = { ...createDemoConfig("shop"), recordingDisclosure };
      const today = String(buildTelnyxAssistantUpdate(config, BASE).instructions);
      const toolNames = leanToolNames(config, BASE);
      const lean = buildLabS2sPrompt(config, { callAccess: "allowed", callerPhone: "+13125550188", localDate: "x", localTime: "y", timezone: "America/Chicago" }, { openTimes: null, towns: [] }, toolNames);
      expect(notice.test(lean)).toBe(notice.test(today) && toolNames.includes("request_human"));
    }
    const withNotice = { ...createDemoConfig("shop"), recordingDisclosure: "This call may be recorded for quality." };
    expect(notice.test(String(buildTelnyxAssistantUpdate(withNotice, BASE).instructions))).toBe(true);
  });

  it("a shop with the address or the area check switched off never hears about either", () => {
    const context = { callAccess: "allowed" as const, callerPhone: "+13125550188", localDate: "x", localTime: "y", timezone: "America/Chicago" };
    const times = { openTimes: { spoken: "tomorrow at 9", starts: ["2026-12-03T15:00:00.000Z"] }, towns: ["Springfield IL"] };
    const noArea = buildLabS2sPrompt({ ...createDemoConfig("shop"), callSteps: { ...createDemoConfig("shop").callSteps, checkServiceArea: false } }, context, times);
    expect(noArea).not.toMatch(/shop's area|shop's towns|in the area/);
    expect(noArea).toContain("and the full address");
    const noAddress = buildLabS2sPrompt({ ...createDemoConfig("shop"), callSteps: { ...createDemoConfig("shop").callSteps, askAddress: false } }, context, times);
    expect(noAddress).not.toMatch(/shop's area|full address|once the address|once you have the address/);
    const all = buildLabS2sPrompt(createDemoConfig("shop"), context, times);
    expect(all).toContain("# The shop's towns");
    expect(all).toContain("and the full address");
  });

  it("rollback: lean applied, then taken off, leaves the assistant exactly as never applying it", async () => {
    const { speechToSpeechSettings } = await import("../src/voice/voice-mode.js");
    const store = new InMemoryStore();
    await store.saveConfig({ ...createDemoConfig("shop_a"), paused: false });
    await store.saveProviderRoute({ provider: "telnyx", externalId: "assistant-shop_a", tenantId: "shop_a", createdAt: stamp, updatedAt: stamp });
    const telnyxApply = (assistant: Record<string, unknown>, update: Record<string, unknown>) => {
      const { promote_to_main: _p, ...fields } = update;
      return { ...assistant, ...fields };
    };
    const plan = async (assistant: Record<string, unknown>, options: { lean?: ReturnType<typeof leanVoiceSettings>; speechToSpeech?: ReturnType<typeof speechToSpeechSettings> }) =>
      (await planAssistantPushes({ store, defaultTenantId: "demo", publicBaseUrl: BASE, readAssistant: async () => assistant, ...options }))[0]!;
    const lean = leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "shop_a" });
    const modes = {
      speech_to_speech: { settings: speechToSpeechSettings({ TELNYX_VOICE_MODE: "speech_to_speech", TELNYX_S2S_MODEL: "openai/gpt-live-1", TELNYX_S2S_VOICE: "OpenAILive.marin", TELNYX_S2S_TENANT_IDS: [] } as never), assistant: speechToSpeechAssistant },
      standard: { settings: speechToSpeechSettings({ TELNYX_S2S_TENANT_IDS: [] } as never), assistant: { model: "zai-org/GLM-5.2", delegation_settings: null, voice_settings: { voice: "Telnyx.Other" }, instructions: "old", tools: [] } },
    };
    for (const [mode, { settings, assistant }] of Object.entries(modes)) {
      const never = await plan(assistant, { speechToSpeech: settings });
      const onLean = telnyxApply(assistant, (await plan(assistant, { speechToSpeech: settings, lean })).update);
      expect(onLean.model).toBe(LEAN_VOICE_DEFAULT_MODEL);
      // A second lean push keeps the first snapshot.
      const onLeanTwice = telnyxApply(onLean, (await plan(onLean, { speechToSpeech: settings, lean })).update);
      const back = await plan(onLeanTwice, { speechToSpeech: settings });
      const neverState = telnyxApply(assistant, never.update);
      const backState = telnyxApply(onLeanTwice, back.update);
      const enabled = (state: Record<string, unknown>) => (state.delegation_settings as { enabled?: boolean } | null | undefined)?.enabled === true;
      expect([mode, enabled(backState)]).toEqual([mode, enabled(neverState)]);
      for (const field of ["model", "websocket_settings", "post_conversation_settings", "instructions", "tools", "voice_settings", "dynamic_variables", "telephony_settings"]) {
        expect([mode, field, backState[field as keyof typeof backState]]).toEqual([mode, field, neverState[field as keyof typeof neverState]]);
      }
      if (mode === "speech_to_speech") expect(back.update).toEqual(never.update);
    }
  });
});

describe("review fixes, round 2 (Dec 2)", () => {
  it("the webhook-timeout fallback and the examples ask for an address only when the shop does", async () => {
    const { labS2sFallbackPrompt } = await import("../src/voice/lab-s2s.js");
    const noAddress = { ...createDemoConfig("shop"), callSteps: { ...createDemoConfig("shop").callSteps, askAddress: false } };
    expect(labS2sFallbackPrompt(createDemoConfig("shop"))).toContain("the address with the town");
    expect(labS2sFallbackPrompt(noAddress)).not.toMatch(/address|where the job is/);
    expect(labS2sFallbackPrompt()).not.toContain("the address with the town");
    expect(labS2sFallbackPrompt()).toContain("if they want someone to come out");
    const context = { callAccess: "allowed" as const, callerPhone: "+13125550188", localDate: "x", localTime: "y", timezone: "America/Chicago" };
    expect(buildLabS2sPrompt(noAddress, context, { openTimes: null, towns: [] })).not.toContain("Birch Lane");
    expect(buildLabS2sPrompt(createDemoConfig("shop"), context, { openTimes: null, towns: [] })).toContain("at Birch Lane in Lakeview");
    const lean = buildLeanAssistantPayload(noAddress, BASE, leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "*" }), null);
    expect(String((lean.dynamic_variables as Record<string, unknown>).otto_prompt)).not.toMatch(/address/);
  });

  const baseEnv = { ...demoEnvironment(), DEMO_MODE: false, TELNYX_API_KEY: "synthetic-provider-key", TELNYX_ASSISTANT_ID: "synthetic-assistant", PUBLIC_BASE_URL: BASE };
  const preLean = { model: "zai-org/GLM-5.2", delegation_settings: null, voice_settings: { voice: "Telnyx.Other" }, instructions: "old", tools: [] };
  const onLean = (config: ReturnType<typeof createDemoConfig>) => {
    const { promote_to_main: _p, ...fields } = buildLeanAssistantPayload(config, BASE, leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "*" }), preLean);
    return { ...preLean, ...fields };
  };
  const provider = (assistant: Record<string, unknown>, statuses: number[] = []) => {
    const calls: Array<{ method: string; body: Record<string, unknown> | null }> = [];
    const fetcher = async (_url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ method, body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null });
      if (method === "GET") return Response.json(assistant);
      const status = statuses.shift() ?? 200;
      return status === 200 ? Response.json({ id: "synthetic-assistant" }) : Response.json({ errors: [{ detail: "refused" }] }, { status });
    };
    return { calls, fetcher: fetcher as unknown as typeof fetch };
  };

  it("an owner save after lean is unset (no speech-to-speech here) reads the assistant and puts its old model back", async () => {
    const store = new InMemoryStore();
    const config = createDemoConfig();
    await store.saveConfig(config);
    await store.saveIntegrationSecret(config.tenantId, LEAN_MARKER.provider, LEAN_MARKER.key, "on");
    const telnyx = provider(onLean(config));
    await saveAssistantConfig(store, baseEnv, { ...config, businessName: "Changed" }, telnyx.fetcher, () => undefined);
    expect(telnyx.calls.map((call) => call.method)).toEqual(["GET", "POST"]);
    const body = telnyx.calls[1]!.body!;
    expect(body.model).toBe("zai-org/GLM-5.2");
    expect(body.instructions).not.toBe("{{otto_prompt}}");
    expect(body.dynamic_variables).not.toHaveProperty("otto_pre_lean");
    expect(await store.getIntegrationSecret(config.tenantId, LEAN_MARKER.provider, LEAN_MARKER.key)).toBeNull();
  });

  it("a never-lean shop's save is unchanged: no read, today's payload", async () => {
    const store = new InMemoryStore();
    const config = createDemoConfig();
    await store.saveConfig(config);
    const telnyx = provider({});
    await saveAssistantConfig(store, baseEnv, { ...config, businessName: "Changed" }, telnyx.fetcher, () => undefined);
    expect(telnyx.calls.map((call) => call.method)).toEqual(["POST"]);
    expect(telnyx.calls[0]!.body).toEqual(JSON.parse(JSON.stringify(buildTelnyxAssistantUpdate({ ...config, businessName: "Changed" }, BASE, { voice: baseEnv.TELNYX_VOICE }))));
  });

  it("the provider refuses the speech-to-speech payload: the standard fallback also gets the old model back", async () => {
    const store = new InMemoryStore();
    const config = createDemoConfig();
    await store.saveConfig(config);
    await store.saveIntegrationSecret(config.tenantId, LEAN_MARKER.provider, LEAN_MARKER.key, "on");
    const env = { ...baseEnv, TELNYX_VOICE_MODE: "speech_to_speech" as const, TELNYX_S2S_MODEL: "openai/gpt-live-1", TELNYX_S2S_VOICE: "OpenAILive.marin", TELNYX_S2S_LLM_KEY_REF: "openai" };
    const telnyx = provider(onLean(config), [422]);
    await saveAssistantConfig(store, env, { ...config, businessName: "Changed" }, telnyx.fetcher, () => undefined);
    const posts = telnyx.calls.filter((call) => call.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[0]!.body!.model).toBe("openai/gpt-live-1");
    expect(posts[1]!.body!.model).toBe("zai-org/GLM-5.2");
    expect(posts[1]!.body!.instructions).not.toBe("{{otto_prompt}}");
  });
});

describe("lean marker failure orders (Dec 2, round 3)", () => {
  const baseEnv = { ...demoEnvironment(), DEMO_MODE: false, TELNYX_API_KEY: "synthetic-provider-key", TELNYX_ASSISTANT_ID: "synthetic-assistant", PUBLIC_BASE_URL: BASE };
  const leanEnv = { ...baseEnv, LEAN_VOICE_TENANT_IDS: "*" };
  const preLean = { model: "zai-org/GLM-5.2", delegation_settings: null, instructions: "old", tools: [] };
  const telnyx = (assistant: Record<string, unknown>, postStatus = 200) => {
    const methods: string[] = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      if (!init?.method) return Response.json(assistant);
      return postStatus === 200 ? Response.json({ id: "synthetic-assistant" }) : Response.json({ errors: [] }, { status: postStatus });
    }) as unknown as typeof fetch;
    return { methods, fetcher };
  };
  const marker = (store: InMemoryStore) => store.getIntegrationSecret("demo", LEAN_MARKER.provider, LEAN_MARKER.key);

  it("going lean: the marker can't be stored, so nothing is pushed and nothing is saved", async () => {
    const store = new InMemoryStore();
    const config = createDemoConfig();
    await store.saveConfig(config);
    store.saveIntegrationSecret = async () => { throw new Error("db down"); };
    const provider = telnyx(preLean);
    await expect(saveAssistantConfig(store, leanEnv, { ...config, businessName: "Changed" }, provider.fetcher, () => undefined)).rejects.toThrow("db down");
    expect(provider.methods).toEqual(["GET"]);
    expect((await store.getConfig("demo")).businessName).toBe(config.businessName);
  });

  it("going lean: the provider refuses (4xx), so the marker goes again and the config stays", async () => {
    const store = new InMemoryStore();
    const config = createDemoConfig();
    await store.saveConfig(config);
    const provider = telnyx(preLean, 422);
    await expect(saveAssistantConfig(store, leanEnv, { ...config, businessName: "Changed" }, provider.fetcher, () => undefined)).rejects.toThrow("Voice configuration update failed");
    expect(await marker(store)).toBeNull();
    expect((await store.getConfig("demo")).businessName).toBe(config.businessName);
  });

  it("leaving lean: the restore is pushed but the marker delete fails, so the save still completes and the marker stays", async () => {
    const store = new InMemoryStore();
    const config = createDemoConfig();
    await store.saveConfig(config);
    await store.saveIntegrationSecret("demo", LEAN_MARKER.provider, LEAN_MARKER.key, "on");
    store.deleteIntegrationSecret = async () => { throw new Error("db down"); };
    const { promote_to_main: _p, ...lean } = buildLeanAssistantPayload(config, BASE, leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "*" }), preLean);
    const provider = telnyx({ ...preLean, ...lean });
    await saveAssistantConfig(store, baseEnv, { ...config, businessName: "Changed" }, provider.fetcher, () => undefined);
    expect(provider.methods).toEqual(["GET", "POST"]);
    expect((await store.getConfig("demo")).businessName).toBe("Changed");
    expect(await marker(store)).toBe("on");
  });

  it("leaving lean: the provider refuses the restore, so the marker stays for the next save", async () => {
    const store = new InMemoryStore();
    const config = createDemoConfig();
    await store.saveConfig(config);
    await store.saveIntegrationSecret("demo", LEAN_MARKER.provider, LEAN_MARKER.key, "on");
    const { promote_to_main: _p, ...lean } = buildLeanAssistantPayload(config, BASE, leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "*" }), preLean);
    const provider = telnyx({ ...preLean, ...lean }, 503);
    await expect(saveAssistantConfig(store, baseEnv, { ...config, businessName: "Changed" }, provider.fetcher, () => undefined)).rejects.toThrow("Voice configuration update failed");
    expect(await marker(store)).toBe("on");
    expect((await store.getConfig("demo")).businessName).toBe(config.businessName);
  });

  it("going lean: a 5xx or a network failure may have been applied, so the marker stays", async () => {
    for (const failure of ["503", "network"] as const) {
      const store = new InMemoryStore();
      const config = createDemoConfig();
      await store.saveConfig(config);
      const fetcher = (async (_url: unknown, init?: RequestInit) => {
        if (!init?.method) return Response.json(preLean);
        if (failure === "network") throw new TypeError("fetch failed");
        return Response.json({ errors: [] }, { status: 503 });
      }) as unknown as typeof fetch;
      await expect(saveAssistantConfig(store, leanEnv, { ...config, businessName: "Changed" }, fetcher, () => undefined)).rejects.toThrow();
      expect([failure, await marker(store)]).toEqual([failure, "on"]);
      expect((await store.getConfig("demo")).businessName).toBe(config.businessName);
    }
  });
});

describe("examples never ask a question after the goodbye (follow-up to #172)", () => {
  it("with and without find_address", async () => {
    const { buildLabS2sPrompt, labS2sToolNames } = await import("../src/voice/lab-s2s.js");
    for (const askAddress of [true, false]) {
      const config = { ...createDemoConfig("shop"), callSteps: { ...createDemoConfig("shop").callSteps, askAddress } };
      const prompt = buildLabS2sPrompt(config, { callAccess: "allowed", callerPhone: "+13125550188", localDate: "x", localTime: "y", timezone: "America/Chicago" }, { openTimes: null, towns: [] }, labS2sToolNames(config));
      // Each example call (blank-line separated): nothing asked after its goodbye.
      for (const call of prompt.slice(prompt.indexOf("# Examples"), prompt.indexOf("# Facts")).split("\n\n")) {
        const afterGoodbye = call.includes("bye now.") ? call.slice(call.indexOf("bye now.")) : "";
        expect(afterGoodbye.split("\n").filter((line) => line.startsWith("Otto") && line.includes("?"))).toEqual([]);
      }
    }
  });

  it("shows the booking examples only when the shop books on the call and has open times (Codex on #174)", () => {
    const config = createDemoConfig("shop");
    const context = { callAccess: "allowed" as const, callerPhone: "+13125550188", localDate: "x", localTime: "y", timezone: "America/Chicago" };
    const withTimes = buildLabS2sPrompt(config, context, { openTimes: { spoken: "tomorrow at 9", starts: ["2026-12-03T15:00:00.000Z"] }, towns: [] });
    const noTimes = buildLabS2sPrompt(config, context, { openTimes: null, towns: [] });
    const noOffer = buildLabS2sPrompt({ ...config, callSteps: { ...config.callSteps, offerTimes: false } }, context, { openTimes: { spoken: "tomorrow at 9", starts: ["2026-12-03T15:00:00.000Z"] }, towns: [] });
    expect(withTimes).toContain("Otto: (book_slot: pending) I've put in the request for nine tomorrow");
    for (const prompt of [noTimes, noOffer]) {
      expect(prompt).not.toContain("(book_slot: pending)");
      expect(prompt).not.toContain("tomorrow at nine. Thanks");
      expect(prompt).toContain("I can't set the time on this call");
    }
  });
});

