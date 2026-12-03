import { describe, expect, it } from "vitest";
import { createDemoConfig } from "../src/domain/config.js";
import type { BusinessConfig } from "../src/domain/models.js";
import { triageEmergency } from "../src/domain/triage.js";
import { triageEmergency as mainTriage } from "./fixtures/triage-main.js";
import * as tables from "./fixtures/triage-phrases.js";

// The ratchet (coordinator on #176) against a frozen copy of main's triage (tests/fixtures/triage-main.ts, db90dc904):
// 1. life safety is exactly main's, both ways, with the same leave-now line;
// 2. urgency is never below main's.
// Checked on every hand-written table phrase and on ~2,000 generated ones, for the demo shop and for a shop with no
// keywords at threshold 0.7.
const RANK = { routine: 0, urgent: 1, life_safety: 2 } as const;
const demo = createDemoConfig("shop");
const shops: Array<[string, BusinessConfig]> = [
  ["demo shop", demo],
  ["no keywords, threshold 0.7", { ...demo, emergencyKeywords: [], emergencyThreshold: 0.7 }],
];

function holds(said: string, shop: BusinessConfig): void {
  const before = mainTriage(said, shop);
  const after = triageEmergency(said, shop);
  const why = `main: ${before.severity}, this branch: ${after.severity}`;
  expect(after.severity === "life_safety", why).toBe(before.severity === "life_safety");
  if (before.severity === "life_safety") expect(after.immediateInstruction, why).toBe(before.immediateInstruction);
  expect(RANK[after.severity], why).toBeGreaterThanOrEqual(RANK[before.severity]);
}

const written = [...new Set(Object.values(tables).flat())];

// Generated: hazard words × verbs × negators × things × filler, plus water and sewage words, in a fixed order.
const SUBJECTS = ["gas", "propane", "natural gas", "the gas line", "the propane tank", "the gas meter", "my gas water heater", "the gas boiler",
  "carbon monoxide", "the CO alarm", "the smoke detector", "smoke", "the fire", "the kitchen", "something burning", "the water", "sewage", "the toilet", "the pipe", "the drain"];
const VERBS = ["is leaking", "leaks", "is hissing", "smells", "is venting", "is escaping", "is burning", "is on fire", "is pouring", "is overflowing",
  "is backing up", "is sounding", "keeps beeping", "ruptured", "is spraying", "won't stop leaking", "can't stop leaking", "is coming up", "is rising", "is fine"];
const NEGATORS = ["", "no ", "not ", "I can't stop ", "I don't think ", "there's no sign ", "it isn't that ", "I can’t tell if "];
const TAILS = ["", " in the kitchen", " near the stove", " under the sink", ", it was repaired last week", " and we're leaving", ", not urgent", " everywhere"];
const generated: string[] = [];
for (let index = 0; generated.length < 2000; index += 1) {
  const subject = SUBJECTS[index % SUBJECTS.length]!;
  const verb = VERBS[Math.floor(index / SUBJECTS.length) % VERBS.length]!;
  const negator = NEGATORS[Math.floor(index / 7) % NEGATORS.length]!;
  const tail = TAILS[Math.floor(index / 11) % TAILS.length]!;
  generated.push(`${negator}${subject} ${verb}${tail}.`);
}

describe("triage ratchet against main", () => {
  it("covers the hand-written tables and two thousand generated phrases", () => {
    expect(written.length).toBeGreaterThan(250);
    expect(new Set(generated).size).toBeGreaterThan(1500);
  });
  for (const [name, shop] of shops) {
    it.each(written)(`${name}: %s`, (said) => holds(said, shop));
    it(`${name}: generated phrases`, () => {
      for (const said of generated) holds(said, shop);
    });
  }
});
