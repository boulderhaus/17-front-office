import { describe, expect, it } from "vitest";
import { createDemoConfig } from "../src/domain/config.js";
import { triageEmergency, WATER_SHUTOFF_INSTRUCTION } from "../src/domain/triage.js";
import { voiceSeverity } from "../src/http/app.js";
import { FLOOR_LIFE_SAFETY as LIFE_SAFETY, FLOOR_NOT_GAS as NOT_GAS, FLOOR_URGENT as URGENT, FLOOR_ROUTINE as ROUTINE, FLOOR_TIP as TIP, FLOOR_NO_TIP as NO_TIP } from "./fixtures/triage-phrases.js";

const config = createDemoConfig("shop");
const GAS_LINE = "Leave the building, avoid switches or flames, and call 911 or the gas utility from outside.";

// Codex's 100 probes from the second #174 review, and the coordinator's follow-ups. A false urgent is cheap; a false
// routine is dangerous.

// Codex on #176: false life-safety results from #176's first gas rule. A gas appliance leaking water, a denied leak, or
// gas next to an unrelated leak is not a gas leak; evacuating someone over a water leak is harmful.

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
