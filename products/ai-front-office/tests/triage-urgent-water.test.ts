import { describe, expect, it } from "vitest";
import { createDemoConfig } from "../src/domain/config.js";
import { triageEmergency, WATER_SHUTOFF_INSTRUCTION } from "../src/domain/triage.js";

const config = createDemoConfig("shop");

describe("urgent water, sewage, heat and an urgent request (Dec 2 review of #172)", () => {
  it.each([
    "Water is rushing into my basement.",
    "My pipes are busted under the kitchen sink.",
    "A pipe burst in the laundry room.",
    "The kitchen is flooding.",
    "Water's pouring through the ceiling.",
    "Sewage is backing up into the tub.",
    "We have a sewer backup in the basement.",
    "No heat and it's freezing in here.",
  ])("%s scores urgent", (said) => {
    const decision = triageEmergency(said, config);
    expect(decision).toMatchObject({ emergency: true, severity: "urgent" });
  });

  it("a caller asking for urgent is urgent, by the flag or in their words", () => {
    expect(triageEmergency("Kitchen faucet drips.", config, undefined, undefined, { urgentRequested: true })).toMatchObject({ emergency: true, severity: "urgent" });
    expect(triageEmergency("Kitchen faucet drips. Can you mark it as urgent?", config)).toMatchObject({ emergency: true, severity: "urgent" });
    expect(triageEmergency("Kitchen faucet drips; caller asks to mark it urgent", config)).toMatchObject({ emergency: true, severity: "urgent" });
    expect(triageEmergency("Kitchen faucet drips. It's not urgent.", config)).toMatchObject({ emergency: false, severity: "routine" });
  });

  it("the tip matches the hazard, from the whole clause: water shutoff only for clean water, sewage wins", () => {
    expect(triageEmergency("Water is rushing into my basement.", config).spokenTip).toBe(WATER_SHUTOFF_INSTRUCTION);
    expect(triageEmergency("It's not draining, water's pouring out.", config).spokenTip).toBe(WATER_SHUTOFF_INSTRUCTION);
    expect(triageEmergency("Sewage is backing up into the tub.", config).spokenTip).toBeNull();
    expect(triageEmergency("The drain is flooding with sewage.", config).spokenTip).toBeNull();
    expect(triageEmergency("No heat and it's freezing in here.", config).spokenTip).toBeNull();
    expect(triageEmergency("Kitchen faucet drips.", config, undefined, undefined, { urgentRequested: true }).spokenTip).toBeNull();
    // The internal instruction is never the spoken tip.
    expect(triageEmergency("Water is rushing into my basement.", config).immediateInstruction).toBeNull();
  });

  it.each([
    "My kitchen faucet has a slow drip, no flooding.",
    "Slow drip, without flooding.",
    "Slow drip. Do not mark it urgent.",
    "Not urgent, please book next week.",
    "Not urgent, book next week.",
  ])("a negated phrase stays routine: %s", (said) => {
    expect(triageEmergency(said, config)).toMatchObject({ emergency: false, severity: "routine" });
  });

  it.each([
    "It's not draining, water's pouring out.",
    "Not draining and water is pouring out.",
    "The water won't stop running.",
    "The toilet won't stop overflowing.",
    "The valve won't shut off.",
  ])("a negation that doesn't govern the hazard leaves it urgent: %s", (said) => {
    expect(triageEmergency(said, config)).toMatchObject({ emergency: true, severity: "urgent" });
  });

  it("sewage anywhere means no shutoff tip", () => {
    expect(triageEmergency("Sewage is backing up, water is pouring out.", config).spokenTip).toBeNull();
    expect(triageEmergency("The toilet won't stop overflowing.", config).spokenTip).toBeNull();
    expect(triageEmergency("The water won't stop running.", config).spokenTip).toBe(WATER_SHUTOFF_INSTRUCTION);
  });

  it("a slow drip stays routine", () => {
    expect(triageEmergency("My kitchen faucet has a slow drip.", config)).toMatchObject({ emergency: false, severity: "routine" });
  });
});
