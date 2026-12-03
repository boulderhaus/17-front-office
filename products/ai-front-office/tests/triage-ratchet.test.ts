import { describe, expect, it } from "vitest";
import { createDemoConfig } from "../src/domain/config.js";
import type { BusinessConfig } from "../src/domain/models.js";
import { triageEmergency } from "../src/domain/triage.js";
import { triageEmergency as mainTriage } from "./fixtures/triage-main.js";
import * as tables from "./fixtures/triage-phrases.js";

// The ratchet (coordinator on #176): on every table phrase, this branch's triage is at least as severe as main's frozen
// copy (tests/fixtures/triage-main.ts, db90dc904), for the demo shop and a shop with no keywords at threshold 0.7. A
// false routine is the worst failure; each intended step down is listed here, with its reason.
const RANK = { routine: 0, urgent: 1, life_safety: 2 } as const;
const INTENDED_DOWNGRADES: Record<string, string> = {
  // A gas appliance leaking water is a water leak, not a gas leak: no evacuation.
};

const phrases = [...new Set(Object.values(tables).flat())];
const demo = createDemoConfig("shop");
const shops: Array<[string, BusinessConfig]> = [
  ["demo shop", demo],
  ["no keywords, threshold 0.7", { ...demo, emergencyKeywords: [], emergencyThreshold: 0.7 }],
];

describe("triage never drops below main", () => {
  it("covers the tables", () => {
    expect(phrases.length).toBeGreaterThan(250);
  });
  for (const [name, shop] of shops) {
    it.each(phrases)(`${name}: %s`, (said) => {
      const before = mainTriage(said, shop).severity;
      const after = triageEmergency(said, shop).severity;
      if (said in INTENDED_DOWNGRADES) return;
      expect(RANK[after], `main said ${before}, this branch says ${after}`).toBeGreaterThanOrEqual(RANK[before]);
    });
  }
});
