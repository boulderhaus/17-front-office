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
  // Codex on #176: gas releases, which win over water and never get the water tip.
  "The gas pipe ruptured.", "Natural gas is venting into the kitchen.", "The gas meter is spewing fuel.", "The propane connection blew apart.",
  "The gas line has split open.", "I hear a whistle from the gas meter and feel gas blowing out.", "The propane hose snapped and fuel is coming out.",
];
// Codex on #176: false life-safety results from #176's first gas rule. A gas appliance leaking water, a denied leak, or
// gas next to an unrelated leak is not a gas leak; evacuating someone over a water leak is harmful.
const NOT_GAS = [
  "My gas water heater is leaking water.", "The water leak is under my gas boiler.", "The gas furnace has a condensate leak.",
  "I need a gas line for the grill and a leaky faucet fixed.", "Gas appliance service and a leaking kitchen sink, please.",
  "The gas line is fine but the roof is leaking.", "The gas meter isn't leaking.", "The gas pipe has no leak.", "The propane tank is not leaking.",
  "The gas heater is not heating and there are no leaks.", "My gas boiler is hissing normally; I need the thermostat replaced.",
  "The gas dryer is leaking water.", "The gas stove is leaking water underneath.", "The propane tank doesn't smell.",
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
  // Codex on #176: contractions and active-discharge verbs.
  "The toilet’s overflowing.", "The toilet's overflowing.", "The sink's backing up.", "Sewage's coming up in the shower.",
  "Sewage is rising through the floor drain.", "Sewage is gurgling up from the drain.", "The sewer is spilling into our kitchen.",
  "Sewage is pouring out of the cleanout.", "Human waste is flowing out of the toilet.", "The septic tank has burst and sewage is spilling out.",
  "Water is shooting out of the pipe.", "Water is spewing from the supply line.", "Water is coming through the ceiling in a steady stream.",
  "The water main has blown apart.", "My pipe snapped and water is running down the walls.", "We have water ankle deep in the basement.",
  "The water has very suddenly started gushing.", "There is a leak in the main and water is spreading across the floor.",
  "The basement is filling with water.",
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
  "The gas pipe ruptured.", "The gas line has split open.", "The propane hose snapped and fuel is coming out.",
  "The toilet's overflowing.", "Sewage is rising through the floor drain.",
];

describe("triage floor (Codex's second #174 review)", () => {
  it.each(LIFE_SAFETY)("life safety: %s", (said) => {
    expect(triageEmergency(said, config).severity).toBe("life_safety");
  });
  it.each(LIFE_SAFETY.filter((said) => /gas|propane|rotten/i.test(said)))("the leave-now line: %s", (said) => {
    expect(triageEmergency(said, config).immediateInstruction).toBe(GAS_LINE);
  });
  it.each(NOT_GAS)("never the leave-now line: %s", (said) => {
    for (const shop of [config, { ...config, emergencyKeywords: [] }]) {
      const decision = triageEmergency(said, shop);
      expect(decision.severity).not.toBe("life_safety");
      expect(decision.immediateInstruction).toBeNull();
    }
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
