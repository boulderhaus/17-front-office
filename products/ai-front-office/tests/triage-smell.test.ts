import { describe, expect, it } from "vitest";
import { triageEmergency } from "../src/domain/triage.js";

/**
 * A caller unsure what a smell is ("not sure if it's gas or smoke") was triaged routine on a real call (walk 12):
 * the owner got an ordinary "New call" text. A smell said loosely with gas, smoke, propane or burning within about
 * ten words, either order, is a life-safety report; a denial still cancels it, and things only named stay routine.
 */
describe("a loosely described gas or smoke smell", () => {
  const config = { emergencyKeywords: [] as string[], emergencyThreshold: 0.7 };

  it.each([
    "Trying to figure out what this smell is in the kitchen. Not sure if it's, like, gas or smoke.",
    "There's a weird smell upstairs, might be gas",
    "Smells kind of like propane in the garage",
    "We have an odor in the hallway, could be smoke",
    "There's a stink in the basement, maybe gas?",
    "I caught a whiff of something, maybe propane",
    "Is that gas I smell?",
    "Smoke, I think, I can smell it in the bedroom",
    "It smells burning in the laundry room",
    "Not sure if it's gas or smoke but there's a strong smell",
    "the smell might be gas",
    "I don't know if it's gas or smoke, there's a smell by the stove",
    "it's smelling gassy near the dryer",
  ])("escalates: %s", (text) => {
    const decision = triageEmergency(text, config);
    expect(decision).toMatchObject({ emergency: true, severity: "life_safety" });
    expect(decision.immediateInstruction).toMatch(/911/);
  });

  it.each([
    "I don't smell gas",
    "No gas leak, just the pilot light is out",
    "The smoke detector is chirping",
    "I don't smoke",
    "I need a gas stove installed",
    "The gas water heater is making a banging noise",
    "There's a musty smell in the basement",
    "It doesn't smell like gas or smoke",
    "There's no smell of gas at all",
    "The smell is gone and it wasn't gas",
    "My gas bill went up and the dryer smells musty",
    "The smoke detector needs a battery and the fridge smells",
    "There's a smell in the bathroom, it's not smoke and it's not gas",
  ])("stays routine: %s", (text) => {
    expect(triageEmergency(text, config).severity).not.toBe("life_safety");
  });

  it("names what was smelled for the owner's alert, and never pairs words from two caller turns", () => {
    expect(triageEmergency("not sure if it's gas or smoke, there's a smell", config).evidence).toEqual(["possible gas or smoke smell"]);
    expect(triageEmergency("there's an odor, might be propane", config).evidence).toEqual(["possible gas smell"]);
    // Ten words to "gas", twelve to "smoke": the pair counts together.
    expect(triageEmergency("what this smell is in the den. I'm not certain if it's, like, gas or smoke", config).evidence).toEqual(["possible gas or smoke smell"]);
    expect(triageEmergency("there is an odor, maybe something burning", config).evidence).toEqual(["possible smoke smell"]);
    // Ten words apart is the edge of the loose smell check; since #174's follow-up any gas word and a smell in one
    // sentence is life safety too (a false alarm is cheap; a missed gas leak is not).
    expect(triageEmergency("a smell one two three four five six seven eight nine ten gas", config).severity).toBe("life_safety");
    expect(triageEmergency("a smell one two three four five six seven eight nine ten eleven gas", config).severity).toBe("life_safety");
    expect(triageEmergency("a smell one two three four five six seven eight nine ten eleven smoke", config).severity).not.toBe("life_safety");
    expect(triageEmergency("There's a smell in the closet.\nI also need a gas line for the grill.", config).severity).not.toBe("life_safety");
  });
});
