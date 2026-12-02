import { describe, expect, it } from "vitest";
import { listenOnlyMessenger } from "../src/application/call-conductor.js";
import { isGptLiveModel, resolveVoiceMode, speechToSpeechSettings } from "../src/voice/voice-mode.js";

/** Dec 1: OpenAI GPT-Live on Telnyx, after Brock's "robotic, glitchy" walk call on NemotronLabs VoiceChat. */
describe("GPT-Live speaking model", () => {
  const base = { TELNYX_S2S_TENANT_IDS: ["shop_a"], TELNYX_S2S_MODEL: "openai/gpt-live-1", TELNYX_S2S_VOICE: "OpenAILive.marin", TELNYX_S2S_BACKEND_MODEL: "zai-org/GLM-5.3-Flash" };

  it("is the openai/ model family", () => {
    expect(isGptLiveModel("openai/gpt-live-1")).toBe(true);
    expect(isGptLiveModel("nvidia/NVIDIA-NemotronLabs-VoiceChat-11B")).toBe(false);
    expect(isGptLiveModel(undefined)).toBe(false);
  });

  it("carries our OpenAI key by reference, and refuses to go live without one", () => {
    const mode = resolveVoiceMode(speechToSpeechSettings({ ...base, TELNYX_S2S_LLM_KEY_REF: "openai" }), "shop_a", null);
    expect(mode).toMatchObject({ kind: "speech_to_speech", model: "openai/gpt-live-1", llmKeyRef: "openai" });
    expect(() => resolveVoiceMode(speechToSpeechSettings(base), "shop_a", null)).toThrow(/TELNYX_S2S_LLM_KEY_REF/);
  });

  it("keeps the old model free of a key reference", () => {
    const mode = resolveVoiceMode(speechToSpeechSettings({ ...base, TELNYX_S2S_MODEL: "nvidia/NVIDIA-NemotronLabs-VoiceChat-11B", TELNYX_S2S_VOICE: "NemotronVoiceChat.Aria", TELNYX_S2S_LLM_KEY_REF: "openai" }), "shop_a", null);
    expect(mode).not.toHaveProperty("llmKeyRef");
  });

  it("a listen-only conductor drops its notes but still hangs up", async () => {
    const sent: string[] = [];
    const inner = {
      addSystemMessage: async (_id: string, content: string) => { sent.push(content); return "sent" as const; },
      addCallerNote: async (_id: string, content: string) => { sent.push(content); return "sent" as const; },
      hangUp: async () => { sent.push("hangup"); return "sent" as const; },
    };
    const quiet = listenOnlyMessenger(inner);
    expect(await quiet.addSystemMessage("c", "OFFICE: next, ask the caller", "x")).toBe("sent");
    expect(await quiet.addCallerNote("c", "note", "y")).toBe("sent");
    expect(await quiet.hangUp("c", "z")).toBe("sent");
    expect(sent).toEqual(["hangup"]);
  });
});

describe("GPT-Live prompt (Dec 1, Brock's 4/10 lab call)", () => {
  it("sets delivery, gives goals not scripted lines, asks where in the home, and waits on lookups", async () => {
    const { buildGptLivePrompt } = await import("../src/voice/s2s-prompt.js");
    const { createDemoConfig } = await import("../src/domain/config.js");
    const prompt = buildGptLivePrompt({ ...createDemoConfig("t"), customQuestions: ["Do you have pets?"] } as never);
    for (const section of ["# Role", "# Personality and tone", "# Pacing", "# What to find out", "# Lookups", "# Safety"]) expect(prompt).toContain(section);
    expect(prompt).toContain("where in the home it is");
    expect(prompt).toContain("then wait for the answer before you say anything about it");
    expect(prompt).toContain('"Do you have pets?"');
    expect(prompt).not.toContain('"Can I get your name?"');
    expect(prompt).not.toMatch(/\s—\s|OFFICE/);
    expect(prompt.length).toBeLessThan(4_000);
  });

  it("goes to GPT-Live only; the NVIDIA prompt stays for that model", async () => {
    const { speechToSpeechPayload } = await import("../src/voice/voice-mode.js");
    const speech = { instructions: "NVIDIA prompt here, long enough to pass the floor.", liveInstructions: "# Role\nlive", backendInstructions: "backend" };
    const live = speechToSpeechPayload({}, { kind: "speech_to_speech", model: "openai/gpt-live-1", voice: "OpenAILive.cedar", backendModel: "zai-org/GLM-5.3-Flash", llmKeyRef: "openai" }, speech);
    expect(String(live.payload.instructions)).toContain("# Role");
    const old = speechToSpeechPayload({}, { kind: "speech_to_speech", model: "nvidia/NVIDIA-NemotronLabs-VoiceChat-11B", voice: "NemotronVoiceChat.Aria", backendModel: "zai-org/GLM-5.3-Flash" }, speech);
    expect(String(old.payload.instructions)).toContain("NVIDIA prompt");
  });
});

describe("GPT-Live bake-off winners (Dec 1)", () => {
  it("never reads the caller's number aloud, recaps like a person, and lets GPT-Live phrase lookups itself", async () => {
    const { buildGptLivePrompt } = await import("../src/voice/s2s-prompt.js");
    const { createDemoConfig } = await import("../src/domain/config.js");
    const prompt = buildGptLivePrompt(createDemoConfig("t"));
    expect(prompt).toContain("Never read the number out loud.");
    expect(prompt).toContain("not a list");
    expect(prompt).toContain("react to it first");
    const { speechToSpeechPayload } = await import("../src/voice/voice-mode.js");
    const speech = { instructions: "NVIDIA prompt here, long enough to pass the floor.", liveInstructions: "# Role\nlive", backendInstructions: "backend" };
    const live = speechToSpeechPayload({}, { kind: "speech_to_speech", model: "openai/gpt-live-1", voice: "OpenAILive.marin", backendModel: "zai-org/GLM-5.3-Flash", llmKeyRef: "openai" }, speech);
    expect((live.payload.delegation_settings as { speak_results: boolean }).speak_results).toBe(false);
    const old = speechToSpeechPayload({}, { kind: "speech_to_speech", model: "nvidia/NVIDIA-NemotronLabs-VoiceChat-11B", voice: "NemotronVoiceChat.Aria", backendModel: "zai-org/GLM-5.3-Flash" }, speech);
    expect((old.payload.delegation_settings as { speak_results: boolean }).speak_results).toBe(true);
  });
});
