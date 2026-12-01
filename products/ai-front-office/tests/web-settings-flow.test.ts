import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ANYTIME_STEPS, callFlow, joinQuestions, savedQuestions, STEP_ROWS, TRANSFER_ROW, withQuestion } from "../web/src/lib/call-steps.js";

const source = (file: string): string => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");

describe("What Otto does on a call, as a call flow (walk 11-30)", () => {
  it("lists every step in call order, from pickup to your alert, with the same switches as before", () => {
    const flow = callFlow(false);
    // Walk 12: in the order a call goes (the server's call plan); ending a sales call can happen any time, so it sits
    // under the flow instead of at step 2.
    expect(flow.map((node) => (node.kind === "switch" ? node.row.label : node.label))).toEqual([
      "A call comes in", "Greeting", "Safety check", "Name, number and problem", "Ask for the address",
      "Check your service area", "Your questions", "Offer appointment times", "Give your prices", "Answer common questions", "Wrap-up and your alert",
    ]);
    expect(ANYTIME_STEPS.map((row) => row.label)).toEqual(["End sales calls"]);
    // Every switch on the card is in the flow or under it, once; live transfer only where it is turned on, just before the wrap-up.
    expect([...flow.filter((node) => node.kind === "switch").map((node) => node.key), ...ANYTIME_STEPS.map((row) => row.field)].sort()).toEqual(STEP_ROWS.map((row) => row.field).sort());
    const withTransfer = callFlow(true);
    expect(withTransfer.at(-2)).toMatchObject({ kind: "switch", key: TRANSFER_ROW.field });
    expect(flow.filter((node) => node.kind === "locked").map((node) => node.key)).toEqual(["safety", "caller"]);
  });
});

describe("Your questions save one at a time (walk 11-30: \"I expected it to save when it didn't\")", () => {
  it("adds, changes and removes one question in the saved list, in the server's format", () => {
    expect(savedQuestions("")).toEqual([]);
    expect(savedQuestions("Own or rent?\n\n Gate code? ")).toEqual(["Own or rent?", "Gate code?"]);
    expect(joinQuestions(withQuestion([], 0, "  Own   or rent? "))).toBe("Own or rent?");
    expect(withQuestion(["Own or rent?"], 1, "Gate code?")).toEqual(["Own or rent?", "Gate code?"]);
    expect(withQuestion(["Own or rent?", "Gate code?"], 0, "Do you own the home?")).toEqual(["Do you own the home?", "Gate code?"]);
    expect(withQuestion(["Own or rent?", "Gate code?"], 0, "  ")).toEqual(["Gate code?"]);
  });

  it("shows a saved question as text with a pencil, saves Add right away with Saved, and never through the page's Save", () => {
    const sections = source("pages/settings-sections.tsx");
    const questions = sections.slice(sections.indexOf("function CallQuestions()"), sections.indexOf("function QuestionBox("));
    expect(questions).toContain("aria-label={`Edit question ${index + 1}`}");
    expect(questions).toContain("<Pencil");
    expect(questions).toContain("saveField(\"customQuestions\"");
    expect(questions).toContain("flash()");
    expect(questions).not.toContain("set(\"customQuestions\"");
    // Prices and answers: the same saved rows, a Save on each, an example when empty, and the page has no Save button.
    const pairs = sections.slice(sections.indexOf("function SavedPairs("), sections.indexOf("export function AnswersSection()"));
    expect(pairs).toContain("saveField(name");
    // Walk 12: the sample is marked as one, and its button fills it in to change ("Fill in an example").
    expect(pairs).toContain("Fill in an example");
    expect(pairs).not.toContain("Start from this example");
    expect(source("pages/settings.tsx")).toContain('{ ...settingsPage("answers"), form: false,');
  });
});

describe("Names and words: type it or record it (walk 11-30)", () => {
  it("lets Record work before the word is typed, and only offers the respelling (review 11-30)", () => {
    const sayIt = source("components/app/say-it.tsx");
    expect(sayIt).not.toContain("Type the word first.");
    expect(sayIt).not.toContain("onEmpty");
    // What was heard fills the field. The syllable respelling is a suggestion with its own button, never auto-filled.
    expect(sayIt).not.toContain("result.soundsLike");
    expect(sayIt).toContain("const heard = result.heard");
    expect(sayIt).toContain("result.suggestion");
    expect(sayIt).toContain("Use it");
    expect(sayIt).toContain("edit(row.id, { soundsLike: suggestion })");
    expect(sayIt).toContain("How Otto says it");
    expect(sayIt).toContain("Play");
    expect(sayIt).toContain("Remove recording");
  });
});
