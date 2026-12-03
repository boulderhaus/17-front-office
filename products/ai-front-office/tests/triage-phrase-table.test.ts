import { describe, expect, it } from "vitest";
import { createDemoConfig } from "../src/domain/config.js";
import { triageEmergency, WATER_SHUTOFF_INSTRUCTION } from "../src/domain/triage.js";

const config = createDemoConfig("shop");

// Codex's 63 probes from the round-4 review of #172, plus the follow-up's own. A false urgent is cheap; a false routine
// is dangerous, so anything ambiguous belongs on the urgent side.
const ROUTINE = [
  "no hot water", "slow drip", "not urgent", "no rush", "not flooding yet but dripping", "basement flooded last week, now dry",
  "toilet clogged", "sewer smell", "My kitchen faucet has a slow drip, no flooding.", "Slow drip, without flooding.",
  "Slow drip. Do not mark it urgent.", "Not urgent, please book next week.", "Not urgent, book next week.", "No flooding",
  "Without any flooding", "There is no sign of flooding", "The faucet is leaking slowly", "The toilet runs occasionally",
  "The fan won't stop running", "The furnace won't shut off", "The air conditioner won't stop running",
  "Water was pouring yesterday, but it is fixed now", "The burst pipe was repaired yesterday", "I do not want to mark it urgent",
  "We are not experiencing flooding", "The water is not pouring out", "There is no sewage backup", "No sewer backup and no flooding",
  "The pipe burst a few weeks ago and the plumber fixed it", "The garage door won't stop beeping",
];
const URGENT = [
  "water is everywhere", "Water is rushing into my basement.", "My pipes are busted under the kitchen sink.", "A pipe burst in the laundry room.",
  "The kitchen is flooding.", "Water's pouring through the ceiling.", "Sewage is backing up into the tub.", "We have a sewer backup in the basement.",
  "No heat and it's freezing in here.", "It's not draining, water's pouring out.", "Not draining and water is pouring out.", "The water won't stop running.",
  "The toilet won't stop overflowing.", "The valve won't shut off.", "The water won't stop flooding the basement.", "The water will not stop flooding the basement",
  "The water won't stop pouring out", "The water will not shut off", "Water won't stop", "Water cannot stop flowing",
  "No one is home and water is pouring through the ceiling", "No leak upstairs, water is pouring downstairs", "Not a drip but water is pouring out",
  "Not a drip yet water is pouring out", "Not draining while water is pouring out", "Not draining although water is pouring out",
  "Not draining though water is pouring out", "Not draining whereas water is pouring out", "No one here can see water is pouring out",
  "Sewage is backing up, water is pouring out.", "Water is pouring out. Sewage is backing up.", "My valve won’t shut off.", "The toilet won’t stop overflowing.",
  "Please mark it urgent", "This is an emergency", "It is urgent", "Urgent, please", "I need this fixed ASAP",
  "The pipe was fixed last week but it's pouring again", "The basement flooded last week and it's still flooding", "The water heater can't shut off and it's leaking everywhere",
];

describe("triage phrase table (follow-up to #172)", () => {
  it.each(ROUTINE)("routine: %s", (said) => {
    expect(triageEmergency(said, config).severity).toBe("routine");
  });
  it.each(URGENT)("urgent: %s", (said) => {
    expect(triageEmergency(said, config).severity).toBe("urgent");
  });
  it("has at least forty phrases", () => {
    expect(ROUTINE.length + URGENT.length).toBeGreaterThanOrEqual(40);
  });
});

describe("the shutoff tip only for active clean water", () => {
  it.each([
    "Water is rushing into my basement.", "The water won't stop running.", "The valve won't shut off.", "Not draining while water is pouring out",
  ])("gets the tip: %s", (said) => {
    expect(triageEmergency(said, config).spokenTip).toBe(WATER_SHUTOFF_INSTRUCTION);
  });
  it.each([
    "The fan won't stop running", "The furnace won't shut off", "The air conditioner won't stop running", "basement flooded last week, now dry",
    "Sewage is backing up, water is pouring out.", "The toilet won't stop overflowing.", "No heat and it's freezing in here.", "Please mark it urgent",
  ])("no tip: %s", (said) => {
    expect(triageEmergency(said, config).spokenTip).toBeNull();
  });
});
