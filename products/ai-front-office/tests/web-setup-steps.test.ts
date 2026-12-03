import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DIALED_STORAGE_KEY, dialKey, dialStepDone, readDialedMark, SETUP_STEPS, writeDialedMark } from "../web/src/lib/dial-done.js";
import { provenTestLine, type LineInput } from "../web/src/lib/line-status.js";

const source = (file: string): string => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => { data.delete(key); },
    setItem: (key, value) => { data.set(key, value); },
  };
}

describe("setup's step counter (walk 11-30: \"Three steps to go live\", and never flipping by scroll)", () => {
  it("counts three steps: forwarding and its test are one", () => {
    expect(SETUP_STEPS).toEqual(["Your shop", "Your card", "Forward and test"]);
  });

  it("the setup header, the signup page and Calls' setup card use the same three steps; the header never follows the scroll", () => {
    const start = source("pages/start.tsx");
    expect(start).toContain("const STEP_COUNT = SETUP_STEPS.length");
    expect(start).toContain("grid grid-cols-3");
    // One label per step: nothing the card reports while scrolling moves the counter.
    expect(start).toContain("const current = STEPS.find((item) => item.id === step)!");
    expect(start).not.toMatch(/onStage|setStage|stage === "test"/);
    expect(start).toContain('{ id: "forward", n: 3, label: SETUP_STEPS[2] }');
    expect(source("components/app/forwarding-card.tsx")).not.toContain("onStage");
    // Calls' card builds its steps in lib/dial-done (setupCardSteps), from the same SETUP_STEPS.
    expect(source("pages/today.tsx")).toContain("setupCardSteps(");
    expect(source("lib/dial-done.ts")).toContain("label: SETUP_STEPS[2]");
    const signup = readFileSync(new URL("../src/admin/render.ts", import.meta.url), "utf8");
    expect(signup).toContain("Step 1 of 3 · Your shop");
    expect(signup).toContain("grid-template-columns:repeat(3,1fr)");
  });
});

describe("the dial step after the owner comes back from the Phone app (walk 11-30)", () => {
  const key = dialKey({ number: "+19415550123", code: "*72 941 555 0100" });

  it("keys the mark by business number and code; the iPhone switch is its own key; nothing without both", () => {
    expect(key).toBe("+19415550123|*72 941 555 0100");
    expect(dialKey({ number: "+19415550123", code: "9415550100", viaSwitch: true })).toBe("+19415550123|switch:9415550100");
    expect(dialKey({ number: null, code: "*72" })).toBeNull();
    expect(dialKey({ number: "+19415550123", code: null })).toBeNull();
  });

  it("shows done once back after a copy, while a test runs, until a test finishes after it", () => {
    const mark = { key: key!, checkAt: null };
    expect(dialStepDone({ mark, key, checkAt: null, checking: false })).toBe(true);
    // The owner taps Test it: still done while it runs.
    expect(dialStepDone({ mark, key, checkAt: "2026-11-30T15:00:00Z", checking: true })).toBe(true);
    // That test finished (failed): the code opens again so they can dial it again.
    expect(dialStepDone({ mark, key, checkAt: "2026-11-30T15:00:00Z", checking: false })).toBe(false);
  });

  it("never marks another code (a new choice or a different number) done", () => {
    const mark = { key: key!, checkAt: null };
    expect(dialStepDone({ mark, key: dialKey({ number: "+19415550123", code: "*71 941 555 0100" }), checkAt: null, checking: false })).toBe(false);
    expect(dialStepDone({ mark, key: null, checkAt: null, checking: false })).toBe(false);
    expect(dialStepDone({ mark: null, key, checkAt: null, checking: false })).toBe(false);
  });

  it("keeps the mark for the session, survives blocked or junk storage, and Dial it again clears it", () => {
    const storage = memoryStorage();
    writeDialedMark(storage, { key: key!, checkAt: "2026-11-30T14:00:00Z" });
    expect(readDialedMark(storage)).toEqual({ key, checkAt: "2026-11-30T14:00:00Z" });
    writeDialedMark(storage, null);
    expect(readDialedMark(storage)).toBeNull();
    storage.setItem(DIALED_STORAGE_KEY, "{not json");
    expect(readDialedMark(storage)).toBeNull();
    storage.setItem(DIALED_STORAGE_KEY, JSON.stringify({ key: 4 }));
    expect(readDialedMark(storage)).toBeNull();
    const blocked = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } };
    expect(readDialedMark(blocked)).toBeNull();
    expect(() => writeDialedMark(blocked, { key: key!, checkAt: null })).not.toThrow();
    expect(readDialedMark(null)).toBeNull();
  });

  it("the card marks it on visibilitychange or a restored pageshow, never for a clear code, and focuses Test it", () => {
    const card = source("components/app/forwarding-card.tsx");
    expect(card).toContain("const markKey = clearing || (ringCodes && !progress.allTyped) ? null : dialKey(");
    expect(card).toContain('document.addEventListener("visibilitychange", back)');
    expect(card).toContain('window.addEventListener("pageshow", back)');
    expect(card).toContain("testRef.current?.focus({ preventScroll: true })");
    const stepTwo = card.slice(card.indexOf("<Step icon={Hash}"), card.indexOf("<Step icon={PhoneCall}"));
    // Walk 11-30: the same green check as every done step, never a gray one. Walk 12: only once they came back from
    // the Phone app (the saved mark), never on the copy itself, before they've dialed.
    expect(stepTwo).toContain("done={(passed && !clearing && !noCodes) || dialDone} title=");
    expect(stepTwo).not.toContain("(dialed && !clearing)");
    expect(card).not.toMatch(/muted=\{|bg-muted-foreground text-white/);
    expect(stepTwo).toContain('>{isIphone ? "Show again" : "Dial it again"}</Button>');
    // A copy on a computer still never counts as a dial.
    expect(card).toContain('Boolean(dialCode) && copied === dialCode && platform !== "desktop"');
  });
});

describe("All set says the test call worked, from the stored result only (walk 11-30)", () => {
  const line = (patch: Partial<LineInput> & { lastTest?: NonNullable<LineInput["business"]["lastTest"]> | null }): LineInput => ({
    number: "+19415550100",
    mode: patch.mode ?? "overflow",
    confirmedAt: patch.confirmedAt === undefined ? "2026-11-30T14:00:00Z" : patch.confirmedAt,
    check: patch.check ?? { status: "passed" },
    business: { everyCallOn: false, update: null, plan: { on: "*71" }, ...(patch.business ?? {}), lastTest: patch.lastTest === undefined ? null : patch.lastTest },
  });

  it("ring first: how long the phone rang, then Otto answered", () => {
    expect(provenTestLine(line({ lastTest: { mode: "ring-first", at: "2026-11-30T14:00:00Z", rangSeconds: 10, timed: true } }))).toBe("Your phone rang about 10 seconds, then Otto answered.");
    expect(provenTestLine(line({ lastTest: { mode: "ring-first", at: "2026-11-30T14:00:00Z", rangSeconds: null } }))).toBe("A call you didn’t answer went to Otto.");
  });

  it("every call: won't ring only when our own timed call showed it", () => {
    expect(provenTestLine(line({ mode: "always", lastTest: { mode: "every-call", at: "2026-11-30T14:00:00Z", rangSeconds: null, timed: true } }))).toBe("Otto answered every call, and your phone didn’t ring.");
    expect(provenTestLine(line({ mode: "always", lastTest: { mode: "every-call", at: "2026-11-30T14:00:00Z", rangSeconds: null, timed: false } }))).toBe("Your test call reached Otto.");
  });

  it("never claims it without a passed test for today's setup", () => {
    const test = { mode: "ring-first" as const, at: "2026-11-30T14:00:00Z", rangSeconds: 10, timed: true };
    expect(provenTestLine(undefined)).toBeNull();
    expect(provenTestLine(line({ lastTest: null }))).toBeNull();
    expect(provenTestLine(line({ confirmedAt: null, lastTest: test }))).toBeNull();
    expect(provenTestLine(line({ check: { status: "not_reached" }, lastTest: test }))).toBeNull();
    expect(provenTestLine(line({ lastTest: test, business: { everyCallOn: false, update: { leavingEveryCall: false }, plan: { on: "*71" } } }))).toBeNull();
  });

  it("the All set screen shows it under the heading, only when there is one", () => {
    const start = source("pages/start.tsx");
    expect(start).toContain("const proven = waiting ? null : provenTestLine(dashboard.line)");
    expect(start).toContain('<strong className="font-semibold">Test call worked.</strong> {proven}');
  });
});
