import { describe, expect, it } from "vitest";
import { createDemoConfig } from "../src/domain/config.js";
import { triageEmergency, WATER_SHUTOFF_INSTRUCTION } from "../src/domain/triage.js";
import { voiceSeverity } from "../src/http/app.js";

const config = createDemoConfig("shop");
const GAS_LINE = "Leave the building, avoid switches or flames, and call 911 or the gas utility from outside.";

// Codex's 100 probes from the second #174 review, and the coordinator's follow-ups. A false urgent is cheap; a false
// routine is dangerous.
const LIFE_SAFETY = [
  "Propane is leaking.", "The gas line is leaking.", "Natural gas keeps leaking.", "The propane tank has been leaking.",
  "I smell natural gas in the kitchen.", "There is a whiff of propane outside.", "It smells like rotten eggs.",
  "There is smoke coming out of the furnace.", "The kitchen is on fire.", "The carbon monoxide alarm is sounding.",
  "The propane cylinder is leaking.", "Gas is escaping from the meter.", "The gas pipe has a leak.", "There is a leak in the propane line.",
  "The propane tank leaks whenever I open it.", "There is hissing from the gas meter.", "I cannot stop the gas leaking.",
  "No one can breathe in here.", "The gas line won’t stop leaking.", "The gas line won't stop leaking.", "The basement smells of gas.",
  "There's a gas odor by the stove.", "The natural gas line is hissing.",
];
const URGENT = [
  "Water is pouring out and I need it repaired.", "The basement is flooding and the sump pump has stopped.", "No longer draining, water is pouring out.",
  "The basement has been flooding since last week.", "Water is still pouring through the ceiling.", "Sewage is coming up through the tub.",
  "The septic tank is overflowing.", "The drains are backing up.", "The water won't stop running.", "The valve will not shut off.",
  "Water’s pouring out of the ceiling.", "Water's pouring out of the ceiling.", "Water is rapidly pouring out of the pipe.", "Water has started gushing from the wall.",
  "Sewage has been backing up all morning.", "Sewage is backing up.", "Sewage keeps backing up.", "The toilets keep overflowing.",
  "The sewer line is backing up into the house.", "Wastewater is coming up through the shower.", "Raw sewage everywhere in the basement.",
  "The pipe has split and water is pouring.", "Water is leaking fast from the main supply line.", "I cannot stop the flooding.",
  "We cannot contain the flooding.", "There is nothing stopping the flooding.", "It is not just flooding, the ceiling is collapsing.",
  "Water keeps rushing into the basement.", "The hose cannot stop spraying.", "The toilet will not stop overflowing.",
  "The sprinkler valve cannot be shut off.", "The sink is overflowing onto the floor.", "The tub is overflowing.", "The toilet is overflowing.",
  "A pipe ruptured and water is streaming across the room.", "Please mark it urgent.", "This is an emergency.", "I need somebody ASAP.",
  "Please come as soon as possible.", "Urgent, please.", "Please make it urgent.", "We have no heat.", "The heat is out and it is freezing.",
  "The furnace stopped working and the house is below freezing.", "Our air conditioner is broken and an elderly person lives here.",
  "Rainwater is pouring through the roof.", "Floodwater is rushing in from the street.", "The sump pump broke and water is pouring into the basement.",
  "Water is pouring through the ceiling from a roof leak.", "The drains are backing up, and water is pouring out.", "Sewage is backing up and the pipe burst.",
  "Water is pouring out of the clean supply pipe.", "The supply pipe burst.", "The faucet will not stop running.", "The shower valve will not shut off.",
  "Water is everywhere.", "The basement is flooding.", "My radiator burst and hot steam is spraying out.",
  "The burst pipe was repaired; I still need a receipt.", "The pipe burst yesterday and everything is dry now.",
];
const ROUTINE = [
  "No hot water.", "The kitchen faucet has a slow drip, no flooding.", "The toilet is clogged.", "The sewer smells bad.", "Do not mark it urgent.",
  "Not urgent, please book next week.", "The fan will not stop running.", "The water heater will not stop beeping.", "The dishwasher will not stop beeping.",
  "The furnace will not shut off.", "Can you inspect my water heater?", "I would like an estimate for a faucet replacement.", "Do you service heat pumps?",
  "The thermostat display is blank.", "I need a copy of my invoice.", "The toilet runs occasionally.", "There is no flooding.", "Without any flooding.",
  "We are not experiencing flooding.", "The water is not pouring out.", "It isn't flooding.", "Not flooding, just a drip.", "There's no gas smell.",
  "I don't smell gas.", "The water heater fan will not stop running.", "The water pump will not stop running.",
  "My water softener will not stop beeping.", "The water heater is broken and I need it fixed.",
];
const TIP = [
  "Water is pouring out and I need it repaired.", "Water is pouring out of the clean supply pipe.", "The supply pipe burst.", "The faucet will not stop running.",
  "The shower valve will not shut off.", "Water’s pouring out of the ceiling.", "A pipe ruptured and water is streaming across the room.", "The water won't stop running.",
];
const NO_TIP = [
  "The burst pipe was repaired; I still need a receipt.", "The pipe burst yesterday and everything is dry now.", "Rainwater is pouring through the roof.",
  "Water is pouring through the ceiling from a roof leak.", "Floodwater is rushing in from the street.", "The sump pump broke and water is pouring into the basement.",
  "The water heater fan will not stop running.", "The water pump will not stop running.", "The fan will not stop running.",
  "The drains are backing up, and water is pouring out.", "Sewage is backing up and the pipe burst.", "The toilet is overflowing.", "The sink is overflowing onto the floor.",
  "My radiator burst and hot steam is spraying out.", "Water is everywhere.", "The basement is flooding.",
];

describe("triage floor (Codex's second #174 review)", () => {
  it.each(LIFE_SAFETY)("life safety: %s", (said) => {
    expect(triageEmergency(said, config).severity).toBe("life_safety");
  });
  it.each(LIFE_SAFETY.filter((said) => /gas|propane|rotten/i.test(said)))("the leave-now line: %s", (said) => {
    expect(triageEmergency(said, config).immediateInstruction).toBe(GAS_LINE);
  });
  it.each(URGENT)("urgent: %s", (said) => {
    expect(triageEmergency(said, config).severity).toBe("urgent");
  });
  it.each(ROUTINE)("routine: %s", (said) => {
    expect(triageEmergency(said, config).severity).toBe("routine");
  });
  it.each(["No smell of gas at all.", "I need a gas line run to the grill."])("not life safety (the demo shop lists gas as its own keyword): %s", (said) => {
    expect(triageEmergency(said, { ...config, emergencyKeywords: [] }).severity).toBe("routine");
  });
  it.each(TIP)("shutoff tip: %s", (said) => {
    expect(triageEmergency(said, config).spokenTip).toBe(WATER_SHUTOFF_INSTRUCTION);
  });
  it.each(NO_TIP)("no shutoff tip: %s", (said) => {
    expect(triageEmergency(said, config).spokenTip).not.toBe(WATER_SHUTOFF_INSTRUCTION);
  });
  it.each(["Water is pouring out.", "The septic tank is overflowing.", "Sewage has been backing up all morning.", "I cannot stop the flooding."])(
    "urgent at the strictest owner threshold, even when the voice says routine: %s",
    (said) => {
      for (const emergencyThreshold of [0.5, 0.75, 0.9, 1]) {
        expect(triageEmergency(said, { ...config, emergencyThreshold }, undefined, undefined, { severity: "routine" }).severity).toBe("urgent");
      }
    },
  );
});

describe("the voice model's severity value", () => {
  it("passes the three known values, any case", () => {
    expect(voiceSeverity("routine")).toBe("routine");
    expect(voiceSeverity(" Urgent ")).toBe("urgent");
    expect(voiceSeverity("EMERGENCY")).toBe("emergency");
  });
  it("is nothing when nothing was sent", () => {
    for (const value of [undefined, null, ""]) expect(voiceSeverity(value)).toBeUndefined();
  });
  it("fails toward urgent on anything else, never dropping it", () => {
    for (const value of ["high", "critical", "severe", 3, true, {}, ["urgent"]]) expect(voiceSeverity(value)).toBe("urgent");
  });
});
