import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderFounderBooking } from "../src/admin/founder.js";
import { everyCallLikelyOn, passSuperseded, type TestedFor } from "../src/domain/forwarding.js";
import { choiceName, forwardingOn, lastTestWasFor, lineStatus, untestedChoice, untestedLine, type LineInput } from "../web/src/lib/line-status.js";

const source = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("the signup SMS opt-in markup stays byte-identical to origin/main (a carrier campaign was approved against it)", () => {
  const optInLine = (text: string): string => text.split("\n").find((line) => line.startsWith("  const optIn = "))!;

  it("matches the copy frozen from origin/main", () => {
    const frozen = source("tests/fixtures/signup-sms-optin.origin-main.txt").replace(/\n$/, "");
    expect(optInLine(source("src/admin/render.ts"))).toBe(frozen);
  });

  it("matches origin/main itself when git can read it", () => {
    let main: string | null = null;
    try {
      main = execFileSync("git", ["show", "origin/main:products/ai-front-office/src/admin/render.ts"], { cwd: new URL("..", import.meta.url), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      main = null;
    }
    if (main === null) return;
    expect(optInLine(source("src/admin/render.ts"))).toBe(optInLine(main));
  });
});

const PASS_EVERY_CALL: TestedFor = { mode: "every-call", code: "**21*19415550123#", at: "2026-11-30T20:40:00.000Z", timed: true };
const PASS_RING_FIRST: TestedFor = { mode: "ring-first", code: "**004*19415550123**10#", at: "2026-11-30T20:40:00.000Z", rangSeconds: 10, timed: true };
const later = (status: string, choice: "every-call" | "ring-first" = "ring-first") => ({ startedAt: "2026-11-30T20:50:00.000Z", choice, status });

describe("a later test disproves an older pass (walk 11-30: a stale green 'Forwarding works' for every call)", () => {
  it("every call is disproved by any later result but 'never rang'", () => {
    for (const status of ["phone_answers", "you_answered", "voicemail", "declined", "not_reached", "rings_first"]) expect(passSuperseded(PASS_EVERY_CALL, later(status))).toBe(true);
    expect(passSuperseded(PASS_EVERY_CALL, later("forwards_all"))).toBe(false);
  });

  it("ring first is disproved by any later result but 'rang first'", () => {
    for (const status of ["phone_answers", "you_answered", "voicemail", "declined", "not_reached", "forwards_all"]) expect(passSuperseded(PASS_RING_FIRST, later(status, "every-call"))).toBe(true);
    expect(passSuperseded(PASS_RING_FIRST, later("rings_first", "every-call"))).toBe(false);
  });

  it("nothing to disprove: no pass, a test still calling or cleared, a pass, or a test from before the pass", () => {
    expect(passSuperseded(null, later("not_reached"))).toBe(false);
    expect(passSuperseded(PASS_EVERY_CALL, null)).toBe(false);
    for (const status of ["idle", "calling", "passed"]) expect(passSuperseded(PASS_EVERY_CALL, later(status))).toBe(false);
    expect(passSuperseded(PASS_EVERY_CALL, { startedAt: "2026-11-30T20:30:00.000Z", choice: "ring-first", status: "you_answered" })).toBe(false);
  });
});

describe("Call me now refuses only when the latest evidence says every call is on (walk 11-30)", () => {
  it("the walk: every call passed at 8:40, then ring first picked, ##002# and the ring-first code dialed, and a test rang the phone", () => {
    expect(everyCallLikelyOn({ mode: "overflow", testedFor: PASS_EVERY_CALL, latest: later("you_answered") })).toBe(false);
    // The app saw the clear or ring-first code dialed since: placed, whatever the record says.
    expect(everyCallLikelyOn({ mode: "always", testedFor: PASS_EVERY_CALL, latest: null, dialed: "away" })).toBe(false);
  });

  it("a passed every-call test that is still the latest: held, whatever is picked now", () => {
    expect(everyCallLikelyOn({ mode: "overflow", testedFor: PASS_EVERY_CALL, latest: null })).toBe(true);
    expect(everyCallLikelyOn({ mode: "always", testedFor: PASS_EVERY_CALL, latest: null })).toBe(true);
    // A ring-first test that reached Otto with no ring: every call is on.
    expect(everyCallLikelyOn({ mode: "overflow", testedFor: PASS_RING_FIRST, latest: later("forwards_all") })).toBe(true);
  });

  it("iPhone walk 12-03: the choice alone, or a code the app saw copied, never holds the call (only a test does)", () => {
    // Every call picked, never tested: forwarding isn't confirmed on.
    expect(everyCallLikelyOn({ mode: "always", testedFor: null, latest: null })).toBe(false);
    expect(everyCallLikelyOn({ mode: "always", testedFor: PASS_RING_FIRST, latest: null })).toBe(false);
    // The app saw the every-call code copied or opened: iOS may have blocked it. Not proof.
    expect(everyCallLikelyOn({ mode: "always", testedFor: null, latest: null, dialed: "every-call" })).toBe(false);
    expect(everyCallLikelyOn({ mode: "overflow", testedFor: null, latest: null, dialed: "every-call" })).toBe(false);
    // The walk itself: every call picked, the test failed because the iPhone answered it.
    expect(everyCallLikelyOn({ mode: "always", testedFor: null, latest: later("phone_answers", "every-call"), dialed: "every-call" })).toBe(false);
    expect(everyCallLikelyOn({ mode: "always", testedFor: null, latest: later("you_answered", "every-call") })).toBe(false);
    // Left every call after the app saw its code opened: recorded as assumed, which holds nothing.
    expect(everyCallLikelyOn({ mode: "overflow", testedFor: { ...PASS_EVERY_CALL, assumed: true }, latest: null })).toBe(false);
  });

  it("a test that failed after a pass: the pass no longer holds the call", () => {
    for (const status of ["phone_answers", "you_answered", "voicemail", "declined", "not_reached", "rings_first"]) {
      expect(everyCallLikelyOn({ mode: "always", testedFor: PASS_EVERY_CALL, latest: later(status, "every-call") })).toBe(false);
    }
    // Every call picked after an older ring-first test, still never tested: placed.
    expect(everyCallLikelyOn({ mode: "always", testedFor: null, latest: later("you_answered", "ring-first") })).toBe(false);
    expect(everyCallLikelyOn({ mode: "always", testedFor: null, latest: later("rings_first", "every-call") })).toBe(false);
    expect(everyCallLikelyOn({ mode: "always", testedFor: null, latest: later("not_reached", "every-call") })).toBe(false);
  });

  it("ring first proven, or never tested on ring first: placed", () => {
    expect(everyCallLikelyOn({ mode: "overflow", testedFor: PASS_RING_FIRST, latest: null })).toBe(false);
    expect(everyCallLikelyOn({ mode: "after_hours", testedFor: null, latest: null })).toBe(false);
  });

  it("the help route asks this one decision, with what the app saw dialed, and only for the business number", () => {
    const app = source("src/http/app.ts");
    expect(app).toContain('const dialed = helpRequest.dialed === "away" || helpRequest.dialed === "every-call" ? helpRequest.dialed : null;');
    expect(app).toContain("callTo === state.businessNumber && everyCallLikelyOn({ mode: config.operationMode, testedFor: currentTestedFor(state, now), latest: latestCheck, dialed })");
    const card = source("web/src/components/app/forwarding-card.tsx");
    expect(card).toContain('const dialedHint = cleared ? "away" : dialDone || dialed ? (plan?.forwardsAll || viaSettings ? "every-call" : "away") : null');
    expect(card).toContain('`Otto answers every call on your mobile, so our call would reach Otto, not you. Pick Ring my phone first while we talk, or ${book ? "book a time" : "email our team"}.`');
    // Both ways out: Ring my phone first (while every call is picked) and a time with our team, or (booking not open,
    // walk 12) our team's email.
    const looped = card.slice(card.indexOf("{looped && ("), card.indexOf("{/* The quiet way out"));
    expect(looped).toContain('onClick={() => void setMode("ring")}');
    expect(looped).toContain("Book a time with our team");
    expect(looped).toContain("href={`mailto:${line.helpEmail}`}");
    expect(looped).toContain("Email our team");
  });
});

describe("one source for the forwarding state: card, menu foot and setup (walk 11-30)", () => {
  const line = (patch: Omit<Partial<LineInput>, "business"> & { business?: Partial<LineInput["business"]> }): LineInput => ({
    number: "+19295550199",
    mode: patch.mode ?? "always",
    confirmedAt: "2026-11-30T20:40:00.000Z",
    check: patch.check ?? { status: "you_answered", choice: "ring-first", code: "**004*19415550123**10#" },
    business: { everyCallOn: false, update: null, plan: { on: "**21*19415550123#" }, superseded: true, ...(patch.business ?? {}) },
  });
  const viewer = (input: LineInput) => lineStatus({ preview: false, viewer: { status: "active" }, shop: { paused: false, pausedForBilling: false }, line: input });

  it("a disproved every-call pass is never 'Answering every call' or forwarding on: test again, naming the last test's choice", () => {
    const disproved = line({});
    expect(forwardingOn(disproved)).toBe(false);
    expect(untestedChoice(disproved)).toBe(true);
    // Walk 12: every call passed, then a ring-first test replaced it. Never "every call was never tested".
    expect(viewer(disproved)).toMatchObject({ tone: "pending", label: "Test again", detail: "Your last test was for Ring my phone first.", to: "/app/start?step=forward" });
    expect(lastTestWasFor(disproved)).toBe("Ring my phone first");
    expect(untestedLine(disproved)).toBe("Test again: your last test was for Ring my phone first");
    expect(viewer(line({ mode: "overflow", check: { status: "not_reached", choice: "every-call", code: "**21*19415550123#" }, business: { plan: { on: "**004*19415550123**10#" } } })).detail).toBe("Your last test was for Otto answers every call.");
    // A changed choice with no test of its own (nothing disproved): not tested yet for today's choice.
    const changed = line({ check: { status: "idle" }, business: { superseded: false, update: { clearFirst: null, leavingEveryCall: false } } });
    expect(lastTestWasFor(changed)).toBeNull();
    expect(untestedLine(changed)).toBe("Not tested yet for Otto answers every call");
    // A failed test for today's choice is its own result: not getting calls yet.
    expect(viewer(line({ mode: "overflow", business: { plan: { on: "**004*19415550123**10#" } } })).label).toBe("Not getting calls yet");
    // Without that, a pass for today's choice still reads as working.
    expect(viewer(line({ check: { status: "passed" }, business: { superseded: false, everyCallOn: true } })).label).toBe("Answering every call");
  });

  it("the card's green needs a pass nothing disproved, and its pill names today's choice", () => {
    expect(choiceName("always")).toBe("Otto answers every call");
    expect(choiceName("overflow")).toBe("Ring my phone first");
    expect(choiceName("after_hours")).toBe("Ring my phone first");
    const card = source("web/src/components/app/forwarding-card.tsx");
    expect(card).toContain("const current = confirmed && !business.update && !business.superseded");
    expect(card).toContain("{untestedLine(line)}</span>");
    // The model sets it from the same rule the server's other readers use.
    const model = source("src/http/owner-api-model.ts");
    expect(model).toContain("const testedFor = currentTestedFor(state, now);");
    expect(model).toContain("const superseded = Boolean(state?.testedFor) && !testedFor;");
  });
});

describe("the setup-call booking pages know who is signed in (walk 11-30)", () => {
  const booked = { state: "booked" as const, slot: { start: "2026-12-04T15:30:00.000Z", end: "2026-12-04T15:40:00.000Z" }, timeZone: "America/New_York", callNumber: "(941) 555-0123", justBooked: true };

  it("signed in: Back to Call Otto in the header and as a button, never Sign in", () => {
    const page = renderFounderBooking({ ...booked, back: "/app" });
    expect(page).toContain('<nav><a href="/app">Back to Call Otto</a></nav>');
    expect(page).not.toContain('<a href="/login">Sign in</a>');
    expect(page).toContain('<p class="backtoapp"><a class="button" href="/app">Back to Call Otto</a></p>');
    expect(renderFounderBooking({ state: "reply", reason: "nothing_open", back: "/app/start" })).toContain('<nav><a href="/app/start">Back to Call Otto</a></nav>');
  });

  it("signed out: Sign in on top, and the booked page still has its way into the app", () => {
    const page = renderFounderBooking(booked);
    expect(page).toContain('<nav><a href="/login">Sign in</a></nav>');
    expect(page).toContain('<p class="backtoapp"><a class="button" href="/app">Back to Call Otto</a></p>');
  });
});

describe("walk 12, round 2: forwarding, setup and booking", () => {
  it("D0: the card says it dialed every call only after coming back from the Phone app with that code, never for a tap", () => {
    const card = source("web/src/components/app/forwarding-card.tsx");
    expect(card).toContain('const dialedEveryCall = saved === "always" && dialDone');
    expect(card).toContain('...(dialedEveryCall ? { dialed: "every-call" } : {})');
    const app = source("src/http/app.ts");
    expect(app).toContain('const dialedEveryCall = body.dialed === "every-call";');
    expect(app).toContain("if (leavingEveryCall && evidence.dialedEveryCall) {");
  });

  it("P13: Copy code alone never checks off the dial step; P15: Change has a way back to the saved number", () => {
    const card = source("web/src/components/app/forwarding-card.tsx");
    expect(card).toContain("<Step icon={Hash} done={(passed && !clearing && !noCodes) || dialDone} title=");
    expect(card).toContain("{business.number ? `Keep ${formatPhone(business.number)}` : \"Back\"}");
  });

  it("P16, P17, D14: the forwarding row and notes say what's next, once, in the same words as the menu", () => {
    const sections = source("web/src/pages/settings-sections.tsx");
    expect(sections).toContain("doneLine(dashboard.line.mode)");
    expect(sections).toContain('"Not on yet. Set it up and test it."');
    expect(sections).toContain("`${newCode}, then test it.`");
    expect(sections).toContain("{newCode}. Until you do, calls still work the old way.");
    // "After you save" only while there's an unsaved change; the saved change's box never shows next to it.
    expect(sections).toContain('family === "gsm" && confirmed && edited ? "After you save, dial the new code once to apply it."');
    expect(sections).toContain("{update && !routingEdited && (");
    expect(sections).not.toContain("Finish your change to apply it.");
    const settings = source("web/src/pages/settings.tsx");
    expect(settings).toContain('return `${words} (${dashboard.line.business.plan?.on ? "dial the new code" : "not on yet"})`');
  });

  it("D16: Change how calls are answered has ‹ Settings on a computer too, and keeps How calls are answered lit", () => {
    const start = source("web/src/pages/start.tsx");
    expect(start).toContain('navPath={fromSettings ? "/app/settings/answering" : undefined} hideTitle');
    expect(start).toContain("lg:inline-flex");
    const shell = source("web/src/components/app/shell.tsx");
    expect(shell).toContain("<NavPathContext.Provider value={navPath ?? null}>");
    expect(shell).toContain("return shown ?? path");
  });

  it("D7: the card step links back to the shop name and mobile, and Settings links back to the card", () => {
    const start = source("web/src/pages/start.tsx");
    const card = start.slice(start.indexOf("function CardStep"), start.indexOf("function ActivationNote"));
    expect(card).toContain('<Link to="/app/settings/business"');
    expect(card).toContain(">Edit shop name</Link>");
    expect(card).toContain('<Link to="/app/settings/alerts"');
    expect(card).toContain(">Edit mobile</Link>");
    expect(source("web/src/pages/settings.tsx")).toContain('{dashboard?.needsCard && <Link to="/app/start"');
  });

  it("P14: no booking link while booking isn't open; the looped panel offers our team's email instead", () => {
    const app = source("src/http/app.ts");
    expect(app).toContain("helpBookUrl: dependencies.env.SESSION_SIGNING_KEY && await founderCalendars.connected().catch(() => false) ?");
  });

  it("D21 and P0: a booked call reads as booked, and warns when our call would reach Otto", () => {
    const slot = { start: "2026-12-04T15:30:00.000Z", end: "2026-12-04T15:40:00.000Z" };
    const page = renderFounderBooking({ state: "booked", slot, timeZone: "America/New_York", callNumber: "(555) 555-0177", justBooked: false, reachesOtto: { href: "/app/start?step=forward" } });
    expect(page).toContain("<h1>You’re booked.</h1>");
    expect(page).not.toContain("You’re set");
    expect(page).toContain("so our call would reach Otto.");
    expect(page).toContain('<a href="/app/start?step=forward">Switch to Ring my phone first before your call</a>');
    for (const text of [page, renderFounderBooking({ state: "pick", token: "t", businessName: "Sample Plumbing", timeZone: "America/New_York", slots: [slot], reachesOtto: { number: "(555) 555-0177" } })]) {
      expect(text).not.toMatch(/ — /);
    }
  });
});
