import { describe, expect, it } from "vitest";
import { createDemoConfig } from "../src/domain/config.js";
import { triageEmergency, WATER_SHUTOFF_INSTRUCTION } from "../src/domain/triage.js";

const config = createDemoConfig("shop");

// Codex's probes from the #172 and #174 reviews, plus the follow-up's own. Keywords only ever raise severity: a past or
// fixed problem that names a hazard stays urgent from the keywords (the voice model's own severity can't lower it). Only
// "no flooding" and "not urgent" style negations cancel a keyword. A false urgent is cheap; a false routine is dangerous.
const ROUTINE = [
  "no hot water", "slow drip", "not urgent", "no rush", "not flooding yet but dripping", "toilet clogged", "sewer smell", "My kitchen faucet has a slow drip, no flooding.", "Slow drip, without flooding.",
  "Slow drip. Do not mark it urgent.", "Not urgent, please book next week.", "Not urgent, book next week.", "No flooding",
  "Without any flooding", "There is no sign of flooding", "The faucet is leaking slowly", "The toilet runs occasionally",
  "The fan won't stop running", "The furnace won't shut off", "The air conditioner won't stop running",
  "I do not want to mark it urgent",
  "We are not experiencing flooding", "The water is not pouring out", "The garage door won't stop beeping",
  "The basement fan will not stop running", "The water heater will not stop beeping", "Don't mark it urgent", "There's no gas smell",
  "No gas smell, just a pilot light question", "The dishwasher won't stop beeping",
];
// Past or fixed hazards: the keywords raise them, and the voice model's "routine" doesn't lower them.
const RAISED_BY_KEYWORDS = [
  "basement flooded last week, now dry", "Water was pouring yesterday, but it is fixed now", "The burst pipe was repaired yesterday",
  "There is no sewage backup", "No sewer backup and no flooding", "The pipe burst a few weeks ago and the plumber fixed it",
  "The burst pipe was repaired; I still need a receipt", "The basement flooded last month",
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
  "Water is pouring out and I need it repaired", "The basement is flooding and the sump pump has stopped", "Water is still pouring",
  "Sewage is coming up", "Sewage is coming up through the floor drain", "The septic tank is overflowing", "The septic is backing up",
  "The toilet is overflowing", "Toilet overflowing", "The drains are backing up into the house", "Water keeps pouring from the ceiling",
  "The faucet won't stop running", "Water won't stop leaking from the pipe",
  "The pipe was fixed last week but it's pouring again", "The basement flooded last week and it's still flooding", "The water heater can't shut off and it's leaking everywhere",
];

describe("triage phrase table (follow-up to #172)", () => {
  it.each(ROUTINE)("routine: %s", (said) => {
    expect(triageEmergency(said, config).severity).toBe("routine");
  });
  it.each(URGENT)("urgent: %s", (said) => {
    expect(triageEmergency(said, config).severity).toBe("urgent");
  });
  it.each(RAISED_BY_KEYWORDS)("urgent from keywords even when the voice says routine: %s", (said) => {
    expect(triageEmergency(said, config).severity).toBe("urgent");
    expect(triageEmergency(said, config, undefined, undefined, { severity: "routine" }).severity).toBe("urgent");
  });
  it("has at least forty phrases", () => {
    expect(ROUTINE.length + URGENT.length).toBeGreaterThanOrEqual(40);
  });
});

describe("the shutoff tip only for active clean water", () => {
  it.each([
    "Water is rushing into my basement.", "The water won't stop running.", "The valve won't shut off.", "Not draining while water is pouring out",
    "Water is still pouring", "A pipe burst in the laundry room.", "The faucet won't stop running", "Water is spraying from under the sink",
  ])("gets the tip: %s", (said) => {
    expect(triageEmergency(said, config).spokenTip).toBe(WATER_SHUTOFF_INSTRUCTION);
  });
  it.each([
    "The fan won't stop running", "The furnace won't shut off", "The air conditioner won't stop running", "basement flooded last week, now dry",
    "Sewage is backing up, water is pouring out.", "The toilet won't stop overflowing.", "No heat and it's freezing in here.", "Please mark it urgent",
    "The basement fan will not stop running", "The water heater will not stop beeping", "The drains are backing up into the house",
    "Sewage is coming up", "The septic tank is overflowing", "The toilet is overflowing",
  ])("no tip: %s", (said) => {
    expect(triageEmergency(said, config).spokenTip).toBeNull();
  });
});

describe("gas leaks are life safety", () => {
  it.each([
    "Propane is leaking", "The gas line is leaking", "I smell propane in the kitchen", "There's a natural gas leak by the meter",
    "It smells like gas in here", "The propane tank is leaking", "A smell of propane in the basement",
  ])("life safety: %s", (said) => {
    const decision = triageEmergency(said, config);
    expect(decision.severity).toBe("life_safety");
    expect(decision.emergency).toBe(true);
  });
  it.each(["There's no gas smell", "No gas smell, just a pilot light question"])("routine: %s", (said) => {
    expect(triageEmergency(said, config).severity).toBe("routine");
  });
});

describe("the voice model's severity", () => {
  it.each(["urgent", "emergency"] as const)("%s raises a routine-sounding call to urgent", (severity) => {
    const decision = triageEmergency("The heater is making a strange noise", config, undefined, undefined, { severity, severityReason: "no heat, baby at home" });
    expect(decision.severity).toBe("urgent");
    expect(decision.emergency).toBe(true);
    expect(decision.evidence.join(" ")).toContain(`voice judged it ${severity}`);
  });
  it("routine leaves a routine call routine", () => {
    expect(triageEmergency("The heater is making a strange noise", config, undefined, undefined, { severity: "routine" }).severity).toBe("routine");
  });
  it("never lowers a life-safety call", () => {
    expect(triageEmergency("Propane is leaking", config, undefined, undefined, { severity: "routine" }).severity).toBe("life_safety");
  });
});
