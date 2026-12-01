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
