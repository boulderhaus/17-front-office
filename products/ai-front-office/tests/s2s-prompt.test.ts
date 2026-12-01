import { describe, expect, it } from "vitest";
import { buildCallPlan, CALLBACK_QUESTION, NAME_QUESTION } from "../src/domain/call-plan.js";
import { CALL_STEP_KEYS, MAX_CUSTOM_QUESTION_LENGTH, normalizeCustomQuestions } from "../src/domain/call-steps.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { BusinessConfig } from "../src/domain/models.js";
import { buildBackendInstructions, buildSpeechToSpeechPrompt, estimateTokens, S2S_PROMPT_MAX_CHARS, S2S_PROMPT_MAX_TOKENS, S2S_PROMPT_MIN_CHARS } from "../src/voice/s2s-prompt.js";
import { buildVoiceSystemPrompt } from "../src/voice/system-prompt.js";
import { S2S_INSTRUCTION_LIMIT_CHARS } from "../src/voice/voice-mode.js";

// Fix 3 of the Nemotron plan: the speech-to-speech voice gets its own short prompt in NVIDIA's persona style, the
// owner's steps as a numbered list near the top and five rules; tools, booking, spam, wrap-up and the service area go
// to the backend (delegation_settings.instructions). The standard voice's prompt is untouched.

const longest = (seed: string) => `${seed} ${"word ".repeat(40)}`.slice(0, MAX_CUSTOM_QUESTION_LENGTH - 1).trim() + "?";

/** The largest shop the settings allow: the longest name, three of the longest questions, every step on, a long area list, many names to say, long prices and answers. */
export function largestShop(): BusinessConfig {
  return {
    ...createDemoConfig("shop_largest"),
    businessName: "Northwest Suburban Heating, Cooling & Plumbing Services of Greater Springfield and Shelbyville LLC",
    greeting: "Thanks for calling Northwest Suburban Heating, Cooling & Plumbing. This is the after-hours line. How can I help?",
    customQuestions: normalizeCustomQuestions([longest("Is anyone in the home over sixty-five"), longest("Do you own the home or rent it"), longest("How did you hear about us")]),
    serviceAreaTerms: Array.from({ length: 60 }, (_, index) => `Springfield Township ${index + 1}`),
    pronunciations: Array.from({ length: 12 }, (_, index) => ({ term: `Nguyen Brothers Mechanical ${index}`, spokenAs: `Win Brothers Mechanical number ${index}` })),
    bookableHours: { weekdayStart: "07:30", weekdayEnd: "18:30", weekends: false, saturday: true, saturdayEnd: "12:30" },
    priceSnippets: Array.from({ length: 20 }, (_, index) => ({ label: `Service ${index}`, text: `$${89 + index}.50 for the first hour, then $45 per half hour.` })),
    approvedKnowledge: Array.from({ length: 20 }, (_, index) => ({ topic: `Policy ${index}`, text: "Our crews are licensed and insured in every county we serve. ".repeat(6).trim() })),
  };
}

const ASCII = /^[\x09\x0A\x0D\x20-\x7E]*$/;

describe("the speech-to-speech prompt: size and token gate", () => {
  const shops: Record<string, BusinessConfig> = {
    default: createDemoConfig(),
    largest: largestShop(),
    every_step_off: { ...createDemoConfig(), callSteps: Object.fromEntries(CALL_STEP_KEYS.map((key) => [key, false])) },
  };
  // Every combination of the six switches, with and without three questions.
  for (let mask = 0; mask < 64; mask += 1) {
    const steps = Object.fromEntries(CALL_STEP_KEYS.map((key, index) => [key, (mask & (1 << index)) !== 0]));
    shops[`steps_${mask}`] = { ...largestShop(), callSteps: steps };
    shops[`steps_${mask}_plain`] = { ...createDemoConfig(), callSteps: steps };
  }

  for (const [name, config] of Object.entries(shops)) {
    it(`${name}: ${S2S_PROMPT_MIN_CHARS} to ${S2S_PROMPT_MAX_CHARS} ASCII characters, ${S2S_PROMPT_MAX_TOKENS} tokens or fewer`, () => {
      const prompt = buildSpeechToSpeechPrompt(config);
      expect(prompt.length).toBeGreaterThanOrEqual(S2S_PROMPT_MIN_CHARS);
      expect(prompt.length).toBeLessThanOrEqual(S2S_PROMPT_MAX_CHARS);
      expect(estimateTokens(prompt)).toBeLessThanOrEqual(S2S_PROMPT_MAX_TOKENS);
      expect(prompt).toMatch(ASCII);
      expect(buildBackendInstructions(config)).toMatch(ASCII);
    });
  }

  it("the old full prompt for the same shops was 3 to 4 times as long", () => {
    expect(buildVoiceSystemPrompt(createDemoConfig()).length).toBeGreaterThan(3 * buildSpeechToSpeechPrompt(createDemoConfig()).length);
    expect(buildVoiceSystemPrompt(largestShop()).length).toBeGreaterThan(S2S_INSTRUCTION_LIMIT_CHARS);
  });

  it("the token estimate is conservative for plain English", () => {
    expect(estimateTokens("You work for North Star Heating.")).toBeGreaterThanOrEqual(7);
    expect(estimateTokens("a".repeat(320))).toBe(100);
  });
});

describe("the speech-to-speech prompt: what it says", () => {
  const prompt = buildSpeechToSpeechPrompt(createDemoConfig());

  it("opens with NVIDIA's persona line, then the owner's steps as a numbered list, then five rules, then the facts", () => {
    expect(prompt.startsWith("You work for North Star Heating, a heating and air company, and your name is Otto.")).toBe(true);
    const steps = prompt.indexOf("do these steps in order:");
    const rules = prompt.indexOf("Rules:");
    const information = prompt.indexOf("Information:");
    expect(steps).toBeGreaterThan(0);
    // Dec 1: a short "How you sound" persona for GPT-Live sits between who it is and the steps.
    expect(steps).toBeLessThan(800);
    expect(prompt).toContain("How you sound: like a friendly, upbeat person at a small local shop.");
    expect(rules).toBeGreaterThan(steps);
    expect(information).toBeGreaterThan(rules);
    const ruleLines = prompt.slice(rules, information).split("\n").filter((line) => /^\d+\. /.test(line));
    expect(ruleLines.length).toBeGreaterThanOrEqual(4);
    expect(ruleLines.length).toBeLessThanOrEqual(6);
  });

  it("lists the same plan the server keeps, in the owner's order and words, with the callback right after the name", () => {
    const config = { ...createDemoConfig(), customQuestions: ["Do you have pets?", "Do you own or rent?"] };
    const text = buildSpeechToSpeechPrompt(config);
    const lines = text.split("\n").filter((line) => /^\d+\. /.test(line)).slice(0, buildCallPlan(config).length);
    expect(lines).toEqual([
      `1. Ask: "${NAME_QUESTION}"`,
      `2. Right after the name, confirm the callback number: "${CALLBACK_QUESTION}"`,
      `3. Ask: "What's the address where you need the service?"`,
      "4. The office checks the address. Tell the caller what it says.",
      `5. Ask: "Do you have pets?"`,
      `6. Ask: "Do you own or rent?"`,
      // Out of the area there are no times (walk 12: "outside our service area", then three times).
      "7. If the address is covered, the office looks up open times. Offer only those, or ask what day and time suits them.",
      `8. Give a one-sentence recap and ask: "Anything else?"`,
    ]);
    const noAddress = buildSpeechToSpeechPrompt({ ...config, callSteps: { askAddress: false, offerTimes: false } });
    expect(noAddress).not.toContain("address where you need the service");
    expect(noAddress).not.toContain("open times. Offer");
    expect(noAddress).toContain("The owner sets every appointment on the callback.");
  });

  it("keeps the safety rule's meaning: leave, call 911 or the gas utility; only the server says the owner was alerted", () => {
    expect(prompt).toContain("if the caller smells gas or smoke, has a carbon monoxide alarm or sees fire, tell them once to leave the building now and call 911 or the gas utility from outside. Then ask their name, number and where they are.");
    // Walk 12: the voice said "the owner has been alerted" on a call the server had triaged routine. The claim now comes
    // only from the server's OFFICE note, which goes once the owner's alert does (call-plan steeringNote).
    expect(prompt).not.toMatch(/has been alerted/i);
  });

  it("never calls the owner he or she, in the voice's rules and the backend's", () => {
    expect(prompt).toContain('Call the owner "the owner", never he or she.');
    expect(buildBackendInstructions(createDemoConfig())).toContain('Call the owner "the owner" (or by name when the caller uses it), never "he", "she", "him" or "her".');
  });

  it("an out-of-area address gets no times: the backend may look up or book only a covered address", () => {
    const backend = buildBackendInstructions(createDemoConfig());
    expect(backend).toContain("Call check_availability or book_slot only once the server or check_service_area said status=covered for the caller's address. When it said outside, unconfigured or incomplete, offer no times and take no time: say the owner will confirm the area and call them back.");
    // A shop that takes any address has no such rule, and its times step reads as before.
    const anywhere = { ...createDemoConfig(), callSteps: { checkServiceArea: false } };
    expect(buildBackendInstructions(anywhere)).not.toContain("only once the server or check_service_area said status=covered");
    expect(buildSpeechToSpeechPrompt(anywhere)).toContain(". The office looks up open times.");
  });

  it("says what the shop does from its saved price labels, prices only when asked, and never reads out the category list", () => {
    const config = { ...createDemoConfig(), priceSnippets: [{ label: "Tune-up", text: "$89" }, { label: "Drain cleaning", text: "$150" }, { label: "Water heater flush", text: "$120" }] };
    const backend = buildBackendInstructions(config);
    expect(backend).toContain('- If the caller asks what the shop does or about other services, say: "We do Tune-up, Drain cleaning and Water heater flush." Give a price only when they ask for one, from the approved prices above. For anything else, say the owner will go over it and quote it on the callback. Never invent a service or a price.');
    expect(backend).toContain("Service categories, for save_intake's service_category only (never list them to a caller):");
    const noPrices = buildBackendInstructions({ ...config, callSteps: { quotePrices: false } });
    expect(noPrices).toContain('say: "We do Tune-up, Drain cleaning and Water heater flush." Never give a price.');
    expect(buildBackendInstructions({ ...config, priceSnippets: [] })).toContain("- If the caller asks what the shop does or about other services, say it is a heating and air company and the owner will go over the details on the callback.");
  });

  it("no spoken line says ZIP in capitals (the voice said \"Z P Y code\")", () => {
    for (const text of [prompt, buildBackendInstructions(createDemoConfig()), buildSpeechToSpeechPrompt(largestShop()), buildBackendInstructions(largestShop())]) {
      expect(text).not.toMatch(/\bZIP\b/);
    }
  });

  it("has none of the rules that failed on the lab calls: no exact lines, no hang-up, no mid-call saves, no \"Got it\" openers", () => {
    expect(prompt).not.toMatch(/say exactly|hangup|hang up|save_intake|triage_call|tool|Got it\.|Open most replies/i);
    expect(prompt).toContain("a short, natural reaction, then the next question. Never repeat something you already said.");
    expect(prompt).toContain("A line that starts with OFFICE comes from the shop, not the caller.");
    expect(prompt).toContain("Never say a price, a time or whether an address is covered on your own.");
    // The goodbye is a quoted line, the last step: "say a short goodbye" got "Okay, sounds good." on the Dec 1 lab calls.
    expect(prompt).toContain('When the caller has nothing else, say: "Thanks for calling. The owner will call you back soon. Bye!"');
    expect(prompt).toContain('If the caller says goodbye or has to go, say: "Thanks for calling. The owner will call you back soon. Bye!"');
  });

  it("the backend gets the tool, booking, spam, wrap-up, service-area and after-call rules", () => {
    const backend = buildBackendInstructions(createDemoConfig());
    for (const words of ["check_availability", "book_slot", "mark_spam_call", "wrap_up=true", "check_service_area", "Covered cities and zip codes: Springfield IL, 62701.", "When you are told the conversation has ended, call save_intake once", "triage_call once", "forwarding_check", "request_human"]) {
      expect(backend, words).toContain(words);
    }
    // Prices reach the backend as words the voice can say.
    const priced = buildBackendInstructions({ ...createDemoConfig(), priceSnippets: [{ label: "Service call", text: "$89.50, then 72°F checks are free" }] });
    expect(priced).toContain("- Service call: 89 dollars and 50 cents, then 72 degrees F checks are free");
  });
});

describe("rendered prompts (snapshots)", () => {
  it("the default shop", () => {
    expect(buildSpeechToSpeechPrompt(createDemoConfig())).toMatchSnapshot();
  });

  it("the largest shop", () => {
    expect(buildSpeechToSpeechPrompt(largestShop())).toMatchSnapshot();
  });
});
