import { describe, expect, it } from "vitest";
import { createDemoConfig } from "../src/domain/config.js";
import type { CallRecord } from "../src/domain/models.js";
import { pipelineGoals } from "../src/voice/pipeline-goal.js";
import { pipelineGreetings } from "../src/voice/pipeline-prompt.js";
import { toolSwitchedOff, withNextQuestion, withNextQuestionHint } from "../src/voice/tool-results.js";

const fields = (extra: Partial<CallRecord["fields"]> = {}) => ({ callerName: null, callbackNumber: null, address: null, problemDescription: "", ...extra }) as unknown as CallRecord["fields"];

describe("pipeline goals (voice v3)", () => {
  const config = { ...createDemoConfig("shop"), customQuestions: ["Do you have pets?"] };
  const questions = ["Do you have pets?"];

  it("names the next goal with why, keeps the shop's own question for the end, and never quotes a line to read", () => {
    const fresh = pipelineGoals({ config, call: { fields: fields(), emergency: null } as never, questions, toolEvents: [], booked: false, owner: "Dale" });
    expect(fresh.goal).toMatchObject({ id: "name", expects: "name" });
    expect(fresh.goal.why).toContain("Dale");
    const order = fresh.open;
    expect(order.indexOf("question_1")).toBeGreaterThan(order.indexOf("times"));
    expect(order.at(-1)).toBe("recap");
    for (const id of ["name", "callback", "address"]) expect(order).toContain(id);
  });

  it("takes what the record already holds, in any order, and reports it as known", () => {
    const later = pipelineGoals({
      config, call: { fields: fields({ callerName: "Sam", address: "12 Elm Street, Lakeview", problemDescription: "Slow drip at the kitchen faucet" }), emergency: null } as never,
      questions, toolEvents: [{ tool: "coverage.check", result: "success", metadata: { status: "covered" } }], booked: false, owner: "Dale",
    });
    expect(later.open).not.toContain("name");
    expect(later.open).not.toContain("address");
    expect(later.goal.id).toBe("callback");
    expect(later.known).toMatchObject({ name: "Sam", address: "12 Elm Street, Lakeview", coverage: "covered" });
    const times = pipelineGoals({
      config, call: { fields: fields({ callerName: "Sam", callbackNumber: "+15550100111", address: "12 Elm Street, Lakeview" }), emergency: null } as never,
      questions, toolEvents: [{ tool: "coverage.check", result: "success", metadata: { status: "covered" } }], booked: false, owner: "Dale",
    });
    expect(times.goal.id).toBe("times");
    expect(times.goal.policy).toMatch(/offer exactly two, as a choice/);
    expect(times.goal.policy).toMatch(/what day is best, so Dale knows/);
    expect(times.known.callback).toMatch(/never read it out/);
  });

  it("asks the shop's question near the end, with a reason, and says goodbye when all is done", () => {
    const pets = pipelineGoals({
      config, call: { fields: fields({ callerName: "Sam", callbackNumber: "+15550100111", address: "12 Elm", accessNotes: "Prefers: Thursday morning" }), emergency: null } as never,
      questions, toolEvents: [{ tool: "coverage.check", result: "success", metadata: { status: "covered" } }, { tool: "calendar.availability", result: "success", metadata: { count: 0 } }], booked: false, owner: null,
    });
    expect(pets.goal).toMatchObject({ id: "question_1", when: "near_end" });
    expect(pets.goal.why).toMatch(/so the owner knows before coming out/);
    expect(pets.known.calendar).toBe("looked: nothing open");
  });
});

describe("review V1/V2: booking status and the times goal", () => {
  const config = { ...createDemoConfig("shop"), customQuestions: [] as string[] };
  const ready = fields({ callerName: "Sam", callbackNumber: "+15550100111", address: "12 Elm Street, Lakeview" });
  const covered = { tool: "coverage.check", result: "success" as const, metadata: { status: "covered" } };

  it("V2: offering two times, or an empty first look, does not finish the times goal", () => {
    for (const count of [2, 0]) {
      const g = pipelineGoals({ config, call: { fields: ready, emergency: null } as never, questions: [], toolEvents: [covered, { tool: "calendar.availability", result: "success" as const, metadata: { count } }], owner: "Dale" });
      expect(g.goal.id, String(count)).toBe("times");
    }
    const preferred = pipelineGoals({ config, call: { fields: { ...ready, accessNotes: "Prefers: Thursday morning" }, emergency: null } as never, questions: [], toolEvents: [covered, { tool: "calendar.availability", result: "success" as const, metadata: { count: 0 } }], owner: "Dale" });
    expect(preferred.goal.id).not.toBe("times");
    expect(preferred.known.preferred_time).toBeTruthy();
    // Voice v5 review: a rejection alone is noted but leaves the times goal open.
    const rejected = pipelineGoals({ config, call: { fields: { ...ready, accessNotes: "Side gate. Prefers: not Tuesday" }, emergency: null } as never, questions: [], toolEvents: [covered, { tool: "calendar.availability", result: "success" as const, metadata: { count: 0 } }], owner: "Dale" });
    expect(rejected.goal.id).toBe("times");
    expect(rejected.known.preferred_time).toBeUndefined();
  });

  it("V1: only a confirmed booking is booked; pending says Dale confirms it", () => {
    const at = (status: "confirmed" | "pending" | "conflict" | "unknown") =>
      pipelineGoals({ config, call: { fields: ready, emergency: null } as never, questions: [], toolEvents: [covered], booking: { status }, owner: "Dale" });
    expect(at("confirmed").known.booking).toMatch(/confirmed/);
    expect(at("pending").known.booking).toMatch(/put in the request and Dale confirms it/);
    expect(at("pending").known.booking).toMatch(/never "you're booked"/);
    expect(at("pending").goal.id).not.toBe("times");
    expect(at("conflict").known.booking).toMatch(/taken/);
    expect(at("conflict").goal.id).toBe("times");
    expect(at("unknown").known.booking).not.toMatch(/^confirmed/);
  });
});

describe("pipeline greetings and say lines", () => {
  it("gives the default greeting Otto's name in a few wordings and keeps a shop's own", () => {
    const variants = pipelineGreetings("Thanks for calling Maple Leaf Plumbing. How can I help?");
    expect(variants[0]).toBe("Thanks for calling Maple Leaf Plumbing, this is Otto. How can I help?");
    expect(variants.length).toBeGreaterThanOrEqual(2);
    for (const line of variants) expect(line).toContain("Otto");
    expect(pipelineGreetings("Hey, Dale's Plumbing here!")).toEqual(["Hey, Dale's Plumbing here!"]);
  });

  it("never glues the next question onto a pipeline say line; other voices keep it", () => {
    const off = toolSwitchedOff("offerTimes", { owner: "Dale" });
    const next = 'Ask the caller next, in these words: "Do you have pets?"';
    expect(withNextQuestionHint(off, next)).toEqual({ ...off, next_question: next });
    expect(withNextQuestion(off, next).say).toMatch(/Do you have pets\?$/);
  });
});
