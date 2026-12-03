import { describe, expect, it } from "vitest";
import { createDemoConfig } from "../src/domain/config.js";
import { triageEmergency, WATER_SHUTOFF_INSTRUCTION } from "../src/domain/triage.js";
import { TABLE174_ROUTINE as ROUTINE, TABLE174_RAISED_BY_KEYWORDS as RAISED_BY_KEYWORDS, TABLE174_URGENT as URGENT } from "./fixtures/triage-phrases.js";

const config = createDemoConfig("shop");

// Codex's probes from the #172 and #174 reviews, plus the follow-up's own. Keywords only ever raise severity: a past or
// fixed problem that names a hazard stays urgent from the keywords (the voice model's own severity can't lower it). Only
// "no flooding" and "not urgent" style negations cancel a keyword. A false urgent is cheap; a false routine is dangerous.

// Past or fixed hazards: the keywords raise them, and the voice model's "routine" doesn't lower them.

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
