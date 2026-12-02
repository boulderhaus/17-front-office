import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CallConductor } from "../src/application/call-conductor.js";
import { asksVisitTime, hasPositivePreference, nameAnswerOk, nameInPassing, withPreference } from "../src/domain/pipeline-captures.js";
import { runScript, SCRIPT } from "./fixtures/conductor-script.js";

/** Voice v5 review: the pipeline's own captures, and the old stack untouched. */
describe("voice v5 review fixes", () => {
  it("1. a non-pipeline call's saves and plan progress equal origin/main's, line by line", async () => {
    const main = JSON.parse(readFileSync(new URL("./fixtures/conductor-main.json", import.meta.url), "utf8"));
    expect(await runScript(CallConductor as never)).toEqual(main);
  });

  it("1. the same script on a pipeline call adds only the pipeline's captures", async () => {
    const run = await runScript(CallConductor as never, { pipeline: { notCallerNames: () => ["Maple Leaf Plumbing", "Dale"] } });
    const saves = run.flatMap((step) => step.saves);
    // Name in passing on the opening line; "Smith Plumbing" is no answer; the leak's start time saves nothing.
    expect(saves.filter((save) => save.fields.callerName).map((save) => save.fields.callerName)).toEqual(["Dana Reyes", "Dana Reyes"]);
    expect(run[11]!.saves).toEqual([]);
    expect(saves.filter((save) => save.fields.accessNotes).map((save) => save.fields.accessNotes)).toEqual(["Prefers: After three, not Tuesday."]);
  });

  it("2. Prefers is added to existing access notes, an earlier Prefers replaced, never duplicated", () => {
    expect(withPreference("Use side entrance; dog in yard", "Tuesday morning")).toBe("Use side entrance; dog in yard. Prefers: Tuesday morning");
    const once = withPreference("Gate code is on the door.", "Monday");
    expect(once).toBe("Gate code is on the door. Prefers: Monday");
    expect(withPreference(once, "Friday afternoon")).toBe("Gate code is on the door. Prefers: Friday afternoon");
    expect(withPreference(null, "after 3")).toBe("Prefers: after 3");
    expect(withPreference(withPreference(null, "Monday"), "Tuesday").match(/Prefers:/g)).toHaveLength(1);
  });

  it("3. a name in passing only from first-person self-identification", () => {
    expect(nameInPassing("Hi, my name is Dana Reyes and my faucet drips.")).toBe("Dana Reyes");
    expect(nameInPassing("Hi, this is Dana. The faucet drips.")).toBe("Dana");
    expect(nameInPassing("Yeah, my name is Dr. Dana Reyes.")).toMatch(/Dana Reyes$/);
    expect(nameInPassing("My name is Mrs. Reyes, calling about the sink.")).toMatch(/Reyes$/);
    for (const text of [
      "The previous contractor said the name is Smith Plumbing.",
      "My neighbor told me his name is Bob.",
      "this is urgent, the faucet won't stop",
      "My name is Smith Plumbing and Heating.",
      "It's Dana.",
    ]) expect(nameInPassing(text), text).toBeNull();
    expect(nameInPassing("Hi, this is Dale.", ["Maple Leaf Plumbing", "Dale"])).toBeNull();
    expect(nameInPassing("My name is Maple Leaf.", ["Maple Leaf Plumbing", "Dale"])).toBeNull();
    expect(nameAnswerOk("The previous contractor said the name is Smith Plumbing.", "Smith Plumbing")).toBe(false);
    expect(nameAnswerOk("Dana Reyes.", "Dana Reyes")).toBe(true);
  });

  it("4a. only a question about when the visit should be", () => {
    for (const text of ["What day works best for you?", "Nothing's open. When would you like someone out?", "Morning or afternoon?", "Does either of those work?", "Which one works better?"]) {
      expect(asksVisitTime(text), text).toBe(true);
    }
    for (const text of ["What time did the leak start?", "What day did you notice it?", "What time is best to call you back?", "Can I grab your name?"]) {
      expect(asksVisitTime(text), text).toBe(false);
    }
  });

  it("4b. a rejection is noted but closes the times goal only with a time that works", () => {
    expect(hasPositivePreference("Prefers: not Tuesday")).toBe(false);
    expect(hasPositivePreference("Prefers: anything but mornings")).toBe(false);
    expect(hasPositivePreference("Prefers: Tuesday doesn't work")).toBe(false);
    expect(hasPositivePreference("Prefers: not Tuesday, Wednesday's fine")).toBe(true);
    expect(hasPositivePreference("Use side entrance. Prefers: Tuesday morning")).toBe(true);
    expect(hasPositivePreference("Use side entrance; dog in yard")).toBe(false);
  });

  it("4c. ordinary spoken answers are captured in the caller's own words, a question naming a time too", async () => {
    for (const answer of ["after three", "after 3", "sometime next week", "first thing tomorrow", "any afternoon", "Could you do Friday?", "Whenever my wife is home"]) {
      const script = [...SCRIPT.slice(0, 15), ["user", answer] as [string, string]];
      const original = SCRIPT.splice(0, SCRIPT.length, ...script);
      try {
        const run = await runScript(CallConductor as never, { pipeline: {} });
        const notes = run.flatMap((step) => step.saves).map((save) => save.fields.accessNotes).filter(Boolean);
        expect(notes, answer).toEqual([`Prefers: ${answer}`]);
      } finally {
        SCRIPT.splice(0, SCRIPT.length, ...original);
      }
    }
    expect(hasPositivePreference("Prefers: after three")).toBe(true);
    expect(hasPositivePreference("Prefers: Whenever my wife is home")).toBe(true);
  });

  it("v8 (real call 11): a name asked without the word name is still captured on a pipeline call", async () => {
    const run = await runScript(CallConductor as never, { pipeline: {} });
    void run;
    const { CallConductor: C } = await import("../src/application/call-conductor.js");
    const saves: Array<Record<string, unknown>> = [];
    const conductor = new C({
      callControlId: "v8:name", tenantId: "shop_script", config: { ...(await import("../src/domain/config.js")).createDemoConfig("shop_script"), customQuestions: [] },
      messenger: { addSystemMessage: async () => "sent", addCallerNote: async () => "sent", hangUp: async () => "sent" },
      scheduler: { set: () => ({}), clear: () => undefined, clock: () => 0 },
      recorder: { saveIntake: async (input: Record<string, unknown>) => { saves.push(input); }, triage: async () => ({ emergency: false, severity: "routine" }), checkServiceArea: async () => ({ status: "covered" }), callerId: async () => "+15555550100", raiseSafetyAlert: async () => true },
      loadFacts: async () => ({ call: null, toolEvents: [], booked: false }),
      pipeline: {},
    } as never);
    const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
    conductor.onItem({ role: "assistant", text: "Thanks for calling, how can I help?" }); await settle();
    conductor.onItem({ role: "user", text: "My kitchen faucet has a slow drip." }); await settle();
    conductor.onItem({ role: "assistant", text: "Oh, a slow drip. Who should I say is calling?" }); await settle();
    conductor.onItem({ role: "user", text: "It's Dana Reyes." }); await settle();
    expect(saves.some((save) => (save.fields as { callerName?: string }).callerName === "Dana Reyes")).toBe(true);
  });

  it("v8 gate (audit B4): a number and address given unasked are captured, and a question for them counts by its goal", async () => {
    const { CallConductor: C } = await import("../src/application/call-conductor.js");
    const saves: Array<Record<string, unknown>> = [];
    const conductor = new C({
      callControlId: "v8:volunteer", tenantId: "shop_script", config: { ...(await import("../src/domain/config.js")).createDemoConfig("shop_script"), customQuestions: [] },
      messenger: { addSystemMessage: async () => "sent", addCallerNote: async () => "sent", hangUp: async () => "sent" },
      scheduler: { set: () => ({}), clear: () => undefined, clock: () => 0 },
      recorder: { saveIntake: async (input: Record<string, unknown>) => { saves.push(input); }, triage: async () => ({ emergency: false, severity: "routine" }), checkServiceArea: async () => ({ status: "covered" }), callerId: async () => "+15555550100", raiseSafetyAlert: async () => true },
      loadFacts: async () => ({ call: null, toolEvents: [], booked: false }),
      pipeline: {},
    } as never);
    const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
    conductor.onItem({ role: "assistant", text: "Thanks for calling, how can I help?" }); await settle();
    conductor.onItem({ role: "user", text: "Hi, this is Jordan Ellis, I'm at 42 Birch Lane in Lakeview, my faucet drips, and this number's the best one to call back." }); await settle();
    const fields = saves.map((save) => save.fields as Record<string, string>);
    expect(fields.some((f) => f.callerName === "Jordan Ellis")).toBe(true);
    expect(fields.some((f) => f.callbackNumber === "+15555550100")).toBe(true);
    expect(fields.some((f) => /42 Birch Lane/.test(f.address ?? ""))).toBe(true);
    // A number question asked without "callback" or "number you're calling": answered by "yeah, this one's good".
    const before = saves.length;
    const c2 = new C({
      callControlId: "v8:goal-ask", tenantId: "shop_script", config: { ...(await import("../src/domain/config.js")).createDemoConfig("shop_script"), customQuestions: [] },
      messenger: { addSystemMessage: async () => "sent", addCallerNote: async () => "sent", hangUp: async () => "sent" },
      scheduler: { set: () => ({}), clear: () => undefined, clock: () => 0 },
      recorder: { saveIntake: async (input: Record<string, unknown>) => { saves.push(input); }, triage: async () => ({ emergency: false, severity: "routine" }), checkServiceArea: async () => ({ status: "covered" }), callerId: async () => "+15555550100", raiseSafetyAlert: async () => true },
      loadFacts: async () => ({ call: null, toolEvents: [], booked: false }),
      pipeline: {},
    } as never);
    c2.onItem({ role: "assistant", text: "Thanks for calling, how can I help?" }); await settle();
    c2.onItem({ role: "user", text: "My kitchen faucet has a slow drip." }); await settle();
    c2.onItem({ role: "assistant", text: "Got it. Best way to reach you, this number you're on?" }); await settle();
    c2.onItem({ role: "user", text: "Yeah, this one's good." }); await settle();
    expect(saves.slice(before).some((save) => (save.fields as { callbackNumber?: string }).callbackNumber === "+15555550100")).toBe(true);
  });
});
