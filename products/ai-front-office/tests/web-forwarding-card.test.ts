import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forwardingPlan } from "../src/domain/forwarding.js";
import { finishReminder, markTyped, parseRingSeq, resetRing, RING_SEQ_STORAGE_KEY, ringProgress, showCode, testHeld, type RingSeq } from "../web/src/lib/ring-codes.js";

/**
 * The forwarding card, rendered (review 12-03, round 3: source-text checks missed two dead ends). The card is rendered
 * to HTML with the owner web app's own React, as an iPhone, an Android and a computer, and the buttons' enabled state
 * is read off the HTML. Synthetic numbers only. Needs web/node_modules: CI installs it before the check; without it
 * (a checkout with only the server's packages) these are skipped locally and fail in CI.
 */
const hasWeb = existsSync(new URL("../web/node_modules/react-dom/package.json", import.meta.url));
if (!hasWeb && process.env.CI) throw new Error("web/node_modules is missing: run npm ci in products/ai-front-office/web before the check");

const OTTO = "+19415550123";
const UA = {
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 27_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.1 Mobile/15E148 Safari/604.1",
  android: "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36",
  desktop: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
} as const;
type Device = keyof typeof UA;

const ringPlan = (misses = 0, carrierName = "T-Mobile USA") => forwardingPlan("gsm", OTTO, "overflow", 2, { carrierName, misses });
const CODES = [ringPlan().on!, ...ringPlan().extras!];

const load = <T>(path: string): Promise<T> => import(/* @vite-ignore */ path) as Promise<T>;

interface Scene { capped?: boolean; autoFailed?: boolean; method?: "auto" | "manual"; device?: Device; misses?: number; status?: string; confirmedAt?: string | null; seq?: RingSeq | null; mode?: "overflow" | "always"; family?: "gsm" | "verizon" }

/** The card's HTML for a paid, live shop whose mobile is the business number. */
async function render(scene: Scene = {}): Promise<string> {
  vi.resetModules();
  vi.stubGlobal("navigator", { userAgent: UA[scene.device ?? "iphone"] });
  const saved = new Map<string, string>();
  if (scene.seq) saved.set(RING_SEQ_STORAGE_KEY, JSON.stringify(scene.seq));
  // The three codes' marks live in localStorage (they survive an app relaunch); the "came back from Phone" mark in sessionStorage.
  const storage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value); }, removeItem: (key: string) => { saved.delete(key); } };
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
  const mode = scene.mode ?? "overflow";
  const family = scene.family ?? "gsm";
  const plan = family === "verizon" ? forwardingPlan("verizon", OTTO, mode, 2) : forwardingPlan("gsm", OTTO, mode, 2, { carrierName: "T-Mobile USA", misses: scene.misses ?? 0 });
  const status = scene.status ?? "idle";
  const dashboard = {
    now: "2026-12-03T18:10:00.000Z",
    shop: { timezone: "America/New_York", businessName: "Gulf Coast Air" },
    line: {
      number: OTTO, mode, confirmedAt: scene.confirmedAt ?? null, forwarding: [],
      check: { status, method: status === "idle" ? null : (scene.method ?? "auto"), startedAt: status === "idle" ? null : "2026-12-03T18:05:00.000Z", choice: mode === "always" ? "every-call" : "ring-first", code: plan.on, callerId: "+15555550199", forwardedAfterSec: status === "forwards_all" ? 3 : null, autoFailed: scene.autoFailed ?? false, capped: scene.capped ?? false, personHungUp: false },
      business: {
        number: "+19415550142", suggested: null, carrier: { name: family === "verizon" ? "Verizon Wireless" : "T-Mobile USA", lineType: "mobile", family, chosen: false }, plan, choices: [],
        update: null, superseded: false, everyCallOn: false, everyCallProven: false, codeApplied: status === "passed", mayForwardAll: false, ringFirstSeconds: 10,
        lastTest: status === "passed" ? { mode: mode === "always" ? "every-call" : "ring-first", at: "2026-12-03T18:05:20.000Z", rangSeconds: 10, timed: true } : null,
      },
      helpRequestedAt: null, helpCall: null, founderEmail: null, helpTeam: false, helpBookUrl: null, helpEmail: "help@example.com",
    },
  };
  // Loaded by path at run time: the server's own typecheck doesn't compile the web app's React code.
  const React = await load<{ createElement: (type: unknown, props: unknown) => unknown }>("../web/node_modules/react/index.js");
  const { renderToStaticMarkup } = await load<{ renderToStaticMarkup: (node: unknown) => string }>("../web/node_modules/react-dom/server.node.js");
  const { ForwardingCard } = await load<{ ForwardingCard: unknown }>("../web/src/components/app/forwarding-card.tsx");
  return renderToStaticMarkup(React.createElement(ForwardingCard, { dashboard }));
}

/** The first <button> whose text ends with `label`, and whether it is disabled. */
function button(html: string, label: string): { found: boolean; disabled: boolean } {
  for (const match of html.matchAll(/<button\b([^>]*)>((?:(?!<\/button>)[\s\S])*)<\/button>/g)) {
    const text = match[2]!.replace(/<[^>]+>/g, "").replace(/&#x27;|&apos;/g, "’").trim();
    if (text === label) return { found: true, disabled: /\sdisabled(=""|\s|$)/.test(match[1]!) };
  }
  return { found: false, disabled: false };
}
const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

afterEach(() => { vi.unstubAllGlobals(); });

describe("which code is on screen and which codes are marked typed are two things (lib/ring-codes)", () => {
  it("marks one code at a time, moves to the next unmarked, and is only done when all three are marked", () => {
    expect(ringProgress(CODES, null)).toEqual({ index: 0, typed: [], allTyped: false, firstUnmarked: 0 });
    const one = markTyped(CODES, null, 0);
    expect(one).toEqual({ key: CODES[0], index: 1, typed: [0] });
    const two = markTyped(CODES, one, 1);
    expect(two).toEqual({ key: CODES[0], index: 2, typed: [0, 1] });
    // Code 3 is on screen and NOT marked: not done.
    expect(ringProgress(CODES, two)).toMatchObject({ index: 2, allTyped: false, firstUnmarked: 2 });
    const three = markTyped(CODES, two, 2);
    expect(ringProgress(CODES, three)).toEqual({ index: 2, typed: [0, 1, 2], allTyped: true, firstUnmarked: null });
    // Looking at a code never marks it; marking out of order comes back for the one that was skipped.
    expect(ringProgress(CODES, showCode(CODES, null, 2))).toMatchObject({ index: 2, typed: [], allTyped: false });
    expect(markTyped(CODES, showCode(CODES, null, 2), 2)).toEqual({ key: CODES[0], index: 0, typed: [2] });
    expect(resetRing(CODES)).toEqual({ key: CODES[0], index: 0, typed: [] });
  });

  it("marks belong to one set of codes: the other form, or another number, starts over", () => {
    const done: RingSeq = { key: CODES[0]!, index: 2, typed: [0, 1, 2] };
    const other = [ringPlan(2).on!, ...ringPlan(2).extras!];
    expect(other[0]).not.toBe(CODES[0]);
    expect(ringProgress(other, done)).toEqual({ index: 0, typed: [], allTyped: false, firstUnmarked: 0 });
    expect(ringProgress(null, done)).toMatchObject({ allTyped: true });
  });

  it("reads what was saved, an older save without marks included, and ignores junk", () => {
    expect(parseRingSeq(JSON.stringify({ key: "k", index: 2, typed: [1, 0, 1] }))).toEqual({ key: "k", index: 2, typed: [0, 1] });
    expect(parseRingSeq(JSON.stringify({ key: "k", index: 2 }))).toEqual({ key: "k", index: 2, typed: [0, 1] });
    for (const junk of [null, "", "{", "[]", JSON.stringify({ key: 1, index: 0 }), JSON.stringify({ key: "k", index: -1 })]) expect(parseRingSeq(junk)).toBeNull();
  });

  it("the test waits for all three marks, never while the codes are hidden (a clear step, the help stage)", () => {
    expect(testHeld({ codes: CODES, allTyped: false, clearing: false, noCodes: false })).toBe(true);
    expect(testHeld({ codes: CODES, allTyped: true, clearing: false, noCodes: false })).toBe(false);
    expect(testHeld({ codes: CODES, allTyped: false, clearing: true, noCodes: false })).toBe(false);
    expect(testHeld({ codes: CODES, allTyped: false, clearing: false, noCodes: true })).toBe(false);
    expect(testHeld({ codes: null, allTyped: false, clearing: false, noCodes: false })).toBe(false);
  });

  it("after a pass the reminder names the first of codes 2 and 3 still to type (the pass proves code 1)", () => {
    expect(finishReminder(CODES, [])).toBe(1);
    expect(finishReminder(CODES, [0])).toBe(1);
    expect(finishReminder(CODES, [0, 1])).toBe(2);
    expect(finishReminder(CODES, [0, 2])).toBe(1);
    expect(finishReminder(CODES, [1, 2])).toBeNull();
    expect(finishReminder(null, [])).toBeNull();
  });
});

describe.skipIf(!hasWeb)("the forwarding card, rendered: ring first's three codes and the test button", () => {
  it("code 1, nothing marked: the test is disabled and the one advance button says where it goes", async () => {
    for (const device of ["iphone", "android", "desktop"] as const) {
      const html = await render({ device });
      expect(text(html)).toContain("Code 1 of 3: when you don’t answer");
      expect(button(html, "Test it")).toEqual({ found: true, disabled: true });
      expect(button(html, "I typed it. Next: code 2 of 3")).toEqual({ found: true, disabled: false });
      expect(text(html)).toContain("Type all 3 codes and mark each one typed, then test.");
    }
  });

  it("code 3 on screen but not marked typed: the test stays disabled until it is marked", async () => {
    for (const device of ["iphone", "android", "desktop"] as const) {
      const html = await render({ device, seq: { key: CODES[0]!, index: 2, typed: [0, 1] } });
      expect(text(html)).toContain("Code 3 of 3: when you decline or are on a call");
      expect(button(html, "Test it")).toEqual({ found: true, disabled: true });
      expect(button(html, "I typed it. Next: test")).toEqual({ found: true, disabled: false });
    }
    // Jumped straight to code 3 with nothing marked (an older saved position can't claim marks it never had).
    const jumped = await render({ seq: { key: CODES[0]!, index: 2, typed: [] } });
    expect(button(jumped, "Test it").disabled).toBe(true);
  });

  it("all three marked typed: the test is enabled", async () => {
    for (const device of ["iphone", "android", "desktop"] as const) {
      const html = await render({ device, seq: { key: CODES[0]!, index: 2, typed: [0, 1, 2] } });
      expect(button(html, "Test it")).toEqual({ found: true, disabled: false });
      expect(text(html)).not.toContain("mark each one typed, then test");
    }
  });

  it("a fresh session at the help stage (no more codes): Test again is enabled, on every device", async () => {
    for (const device of ["iphone", "android", "desktop"] as const) {
      const html = await render({ device, misses: 3, status: "forwards_all" });
      expect(text(html)).toContain("Let’s set it up together");
      expect(button(html, "Test again")).toEqual({ found: true, disabled: false });
      // The codes are hidden here, so nothing asks for marks that can't be given.
      expect(html).not.toContain("I typed it. Next:");
      expect(text(html)).not.toContain("mark each one typed");
      expect(button(html, "Call me now")).toEqual({ found: true, disabled: false });
    }
  });

  it("a clear step hides the codes too: the test is enabled there, whatever was marked", async () => {
    const html = await render({ misses: 1, status: "forwards_all" });
    expect(text(html)).toContain("Clear the old forwarding first");
    expect(button(html, "Test again")).toEqual({ found: true, disabled: false });
    expect(button(html, "I dialed it. Next: your code")).toEqual({ found: true, disabled: false });
  });

  it("the other form after a second miss starts its own three marks", async () => {
    const html = await render({ misses: 2, status: "forwards_all", seq: { key: CODES[0]!, index: 2, typed: [0, 1, 2] } });
    expect(text(html)).toContain("Try this code instead");
    expect(text(html)).toContain("Code 1 of 3");
    expect(button(html, "Test again").disabled).toBe(true);
  });

  it("passed with a code left: the reminder shows until it is marked; nothing left, no reminder", async () => {
    const passed = { status: "passed", confirmedAt: "2026-12-03T18:05:20.000Z" } as const;
    const oneLeft = await render({ ...passed, seq: { key: CODES[0]!, index: 2, typed: [0, 1] } });
    expect(text(oneLeft)).toContain("Finish ring first: code 3 of 3, when you decline or are on a call");
    expect(button(oneLeft, "I typed it")).toEqual({ found: true, disabled: false });
    // Code 3 was on screen (index 2) but never marked: the reminder is still there.
    const shownOnly = await render({ ...passed, seq: { key: CODES[0]!, index: 2, typed: [0] } });
    expect(text(shownOnly)).toContain("Finish ring first: code 2 of 3, when your phone is off or has no signal");
    const none = await render({ ...passed, seq: { key: CODES[0]!, index: 2, typed: [0, 1, 2] } });
    expect(text(none)).not.toContain("Finish ring first");
    // Another device, nothing saved: asked for codes 2 and 3, never code 1 (the pass proves it).
    expect(text(await render(passed))).toContain("Finish ring first: code 2 of 3");
  });

  it("a voicemail miss shows clear and retry first, then the other form, then help: never the same code again", async () => {
    const first = await render({ misses: 1, status: "voicemail" });
    expect(text(first)).toContain("Clear the old forwarding first");
    expect(text(first)).toContain("That code didn’t take. Clear the line with this code, then type your codes again.");
    expect(text(first)).toContain("Your voicemail answered the test.");
    expect(button(first, "I dialed it. Next: your code").found).toBe(true);
    expect(text(first)).toContain("After the clear code and your codes, test again.");
    // The iPhone switch only turns off every-call forwarding, which isn't what failed: never offered here.
    expect(first).not.toContain("Use iPhone Settings instead");
    // A never-rang miss still offers it (forward-all is what's on).
    expect(await render({ misses: 1, status: "forwards_all" })).toContain("Use iPhone Settings instead");
    const second = await render({ misses: 2, status: "voicemail" });
    expect(text(second)).toContain("Try this code instead");
    const third = await render({ misses: 3, status: "voicemail" });
    expect(text(third)).toContain("Let’s set it up together");
    expect(button(third, "Test again")).toEqual({ found: true, disabled: false });
  });

  it("no three-code sequence where there is one code: Verizon ring first and every call test freely", async () => {
    const verizon = await render({ family: "verizon" });
    expect(text(verizon)).not.toContain("of 3");
    expect(button(verizon, "Test it")).toEqual({ found: true, disabled: false });
    const everyCall = await render({ mode: "always" });
    expect(button(everyCall, "Test it")).toEqual({ found: true, disabled: false });
  });
});

describe.skipIf(!hasWeb)("the forwarding card when our test call wasn't placed", () => {
  it("21st check: the record says capped, so the card shows the daily-limit line, not 'We couldn't call you'", async () => {
    const capped = text(await render({ status: "calling", method: "manual", capped: true }));
    expect(capped).toContain("limit on test calls");
    expect(capped).not.toContain("couldn’t call you");
    expect(capped).toContain("from another phone");
  });

  it("a call that failed for another reason still says we couldn't call", async () => {
    const failed = text(await render({ status: "calling", method: "manual", autoFailed: true }));
    expect(failed).toContain("couldn’t call you");
    expect(failed).not.toContain("limit on test calls");
  });
});
