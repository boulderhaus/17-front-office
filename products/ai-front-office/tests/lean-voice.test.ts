import { describe, expect, it } from "vitest";
import { planAssistantPushes, describePush } from "../scripts/configure-telnyx.js";
import { InMemoryStore } from "../src/adapters/in-memory.js";
import { createDemoConfig } from "../src/domain/config.js";
import { buildLabS2sPrompt } from "../src/voice/lab-s2s.js";
import { buildLeanAssistantPayload, isLeanVoiceTenant, leanToolNames, leanVoiceSettings, LEAN_VOICE_DEFAULT_MODEL } from "../src/voice/lean-voice.js";
import { buildTelnyxAssistantUpdate, DEFAULT_TELNYX_VOICE } from "../src/voice/system-prompt.js";

const BASE = "https://front-office.example";
const stamp = "2026-12-02T00:00:00.000Z";
const names = (tools: unknown) => (tools as Array<Record<string, unknown>>).map((tool) => tool.type === "webhook" ? String((tool.webhook as { name: string }).name) : String(tool.type));
const speechToSpeechAssistant = { model: "openai/gpt-live-1", delegation_settings: { enabled: true, model: "zai-org/GLM-5.3-Flash" }, websocket_settings: { enabled: true }, post_conversation_settings: { enabled: true }, voice_settings: { voice: "OpenAILive.marin" }, instructions: "x".repeat(3000), tools: [{ type: "webhook", webhook: { name: "save_intake" } }] };

describe("lean voice rollout (LEAN_VOICE_TENANT_IDS)", () => {
  it("is off unless listed; '*' is every shop", () => {
    expect(isLeanVoiceTenant(leanVoiceSettings({}), "shop")).toBe(false);
    expect(isLeanVoiceTenant(leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "a, shop" }), "shop")).toBe(true);
    expect(isLeanVoiceTenant(leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "a" }), "shop")).toBe(false);
    expect(isLeanVoiceTenant(leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "*" }), "anything")).toBe(true);
    expect(leanVoiceSettings({})).toMatchObject({ model: LEAN_VOICE_DEFAULT_MODEL, voice: DEFAULT_TELNYX_VOICE });
  });

  it("the payload: text model, delegation off, call-start prompt, lean tools; the shop's greeting, recording and telephony kept", () => {
    const config = createDemoConfig("shop");
    const standard = buildTelnyxAssistantUpdate(config, BASE);
    const lean = buildLeanAssistantPayload(config, BASE, leanVoiceSettings({ LEAN_VOICE_TENANT_IDS: "shop" }), speechToSpeechAssistant);
    expect(lean).toMatchObject({ model: LEAN_VOICE_DEFAULT_MODEL, delegation_settings: { enabled: false }, instructions: "{{otto_prompt}}", greeting: standard.greeting, telephony_settings: standard.telephony_settings, websocket_settings: { enabled: false }, post_conversation_settings: { enabled: false } });
    expect((lean.voice_settings as { voice: string }).voice).toBe(DEFAULT_TELNYX_VOICE);
    const tools = names(lean.tools);
    expect(tools).toEqual(expect.arrayContaining(["book_slot", "triage_call", "save_intake", "hangup"]));
    expect(tools).not.toContain("check_service_area");
    expect(tools).not.toContain("check_availability");
    // Every tool the shop has today, minus the two lookups.
    expect(names(standard.tools).filter((name) => !["check_service_area", "check_availability"].includes(name)).sort()).toEqual([...tools].sort());
    expect((lean.dynamic_variables as Record<string, unknown>).opening_greeting).toBe((standard.dynamic_variables as Record<string, unknown>).opening_greeting);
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
    expect(described.after).toMatchObject({ model: LEAN_VOICE_DEFAULT_MODEL, delegation: false, voice: DEFAULT_TELNYX_VOICE });
    const unset = await planAssistantPushes({ store, defaultTenantId: "demo", demoAssistantId: "assistant-demo", publicBaseUrl: BASE, readAssistant: async () => ({}) });
    expect(unset.every((push) => push.mode !== "lean")).toBe(true);
    const blind = await planAssistantPushes({ store, defaultTenantId: "demo", demoAssistantId: "assistant-demo", publicBaseUrl: BASE, lean });
    expect(blind.find((push) => push.tenantId === "shop_a")?.error).toMatch(/read/);
  });

  it("the call-start prompt for a lean shop names only tools it has, and the Dec 2 call rules", () => {
    const config = createDemoConfig("shop");
    const prompt = buildLabS2sPrompt(config, { callAccess: "allowed", callerPhone: "+13125550188", localDate: "Wednesday, December 2, 2026", localTime: "9:00 AM", timezone: "America/Chicago" }, { openTimes: null, towns: ["Springfield IL"] }, leanToolNames(config, BASE));
    expect(prompt).toContain("save_intake once, in the same turn as your goodbye line");
    expect(prompt).toContain("Never say a house number back");
    expect(prompt).toContain("Never promise a visit or a time");
    expect(prompt).toContain("No exclamation marks");
    expect(prompt).toContain("check in once");
    expect(prompt).toContain("The recap is one sentence at most");
    expect(prompt).not.toMatch(/check_service_area|check_availability|STATE note/);
    const labOnly = buildLabS2sPrompt(config, { callAccess: "allowed", callerPhone: "+13125550188", localDate: "x", localTime: "y", timezone: "America/Chicago" }, { openTimes: null, towns: [] });
    expect(labOnly).not.toMatch(/save_intake|get_approved_answer/);
  });
});
