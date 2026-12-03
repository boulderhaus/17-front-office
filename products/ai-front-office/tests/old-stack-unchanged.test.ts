import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { toolFailure, toolLimitReached, toolSwitchedOff, withNextQuestion, TOOL_ROUTES } from "../src/voice/tool-results.js";
import { buildCallPlan } from "../src/domain/call-plan.js";
import { createDemoConfig } from "../src/domain/config.js";
import * as callService from "../src/application/call-service.js";
import { buildTelnyxAssistantUpdate, buildTelnyxGreeting, buildVoiceSystemPrompt } from "../src/voice/system-prompt.js";

/**
 * Review V3: the Telnyx-assistant (and speech-to-speech) stack gets exactly what origin/main gave it, except that no
 * pronoun follows "the owner". tests/fixtures/old-stack-main.json was produced by running these same calls on
 * origin/main's source.
 */
const fixture = JSON.parse(readFileSync(new URL("./fixtures/old-stack-main.json", import.meta.url), "utf8")) as Record<string, unknown>;
const PRONOUN_FIX: Array<[string, string]> = [
  ["I'll pass this to the owner so they can call you back.", "I'll pass this to the owner for a call back."],
  ["The owner will go over pricing when they call you back.", "The owner will go over pricing on the call back."],
  ["The owner will answer that when they call you back.", "The owner will answer that on the call back."],
];
const expected = (value: unknown): unknown => JSON.parse(PRONOUN_FIX.reduce((text, [a, b]) => text.split(a).join(b), JSON.stringify(value)));

describe("old voice stack unchanged (review V3)", () => {
  const tools = Object.values(TOOL_ROUTES);
  const steps = ["screenSalesCalls", "checkServiceArea", "offerTimes", "quotePrices", "answerQuestions"] as const;
  const next = 'Ask the caller next, in these words: "Can I get your name?"';

  it("tool failure, limit and switched-off answers equal origin/main's", () => {
    for (const t of tools) {
      expect(toolFailure(t), t).toEqual(expected(fixture[`failure:${t}`]));
      expect(toolFailure(t, { speechToSpeech: true }), t).toEqual(expected(fixture[`failure_s2s:${t}`]));
      expect(toolLimitReached(t), t).toEqual(expected(fixture[`limit:${t}`]));
      expect(withNextQuestion(toolFailure(t), next), t).toEqual(expected(fixture[`failure_next:${t}`]));
    }
    for (const s of steps) {
      expect(toolSwitchedOff(s), s).toEqual(expected(fixture[`off:${s}`]));
      expect(toolSwitchedOff(s, { speechToSpeech: true }), s).toEqual(expected(fixture[`off_s2s:${s}`]));
    }
  });

  it("plan steps and service messages equal origin/main's", () => {
    const config = { ...createDemoConfig("shop"), customQuestions: ["Do you have pets?"] };
    for (const mode of ["normal", "emergency", "human"] as const) expect(buildCallPlan(config, mode, undefined, { lifeSafety: true }), mode).toEqual(fixture[`plan:${mode}`]);
    for (const k of ["CALENDAR_UNAVAILABLE_MESSAGE", "NO_SLOTS_MESSAGE", "TIMES_OFF_MESSAGE", "OUTSIDE_AREA_TIMES_MESSAGE"]) expect((callService as Record<string, unknown>)[k], k).toEqual(fixture[`message:${k}`]);
  });

  it("call recordings off (every shop until the owner turns them on): the greeting and prompts are origin/main's", () => {
    const config = createDemoConfig("shop");
    // origin/main's opening line was the shop's greeting, trimmed, with nothing before it.
    expect(buildTelnyxGreeting(config)).toBe(config.greeting.trim());
    expect(buildTelnyxGreeting({ ...config, callRecordings: false })).toBe(config.greeting.trim());
    // The add-on changes only the opening line and whether audio is kept: never the prompts the voice works from.
    expect(buildVoiceSystemPrompt({ ...config, callRecordings: true })).toBe(buildVoiceSystemPrompt(config));
    const offUpdate = buildTelnyxAssistantUpdate(config, "https://example.test");
    const onUpdate = buildTelnyxAssistantUpdate({ ...config, callRecordings: true }, "https://example.test");
    const strip = (update: Record<string, unknown>) => JSON.stringify({ ...update, telephony_settings: { ...(update.telephony_settings as object), recording_settings: null }, dynamic_variables: { ...(update.dynamic_variables as object), opening_greeting: null } });
    expect(strip(onUpdate)).toBe(strip(offUpdate));
    expect((offUpdate.telephony_settings as { recording_settings: { enabled: boolean } }).recording_settings.enabled).toBe(false);
  });

  it("no stack says a price depends on the job (nobody configured that claim)", () => {
    for (const s of steps) expect(JSON.stringify([toolSwitchedOff(s), toolSwitchedOff(s, { pipeline: true, owner: "Dale" })])).not.toMatch(/depends on the job/i);
  });
});
