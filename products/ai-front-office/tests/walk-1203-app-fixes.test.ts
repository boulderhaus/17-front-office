import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { alertsRowSummary } from "../web/src/lib/alert-reach.js";
import { CALENDAR_IN_BROWSER } from "../web/src/lib/calendar-connect.js";
import { deleteConfirmed, deleteConfirmProblem } from "../web/src/lib/delete-account.js";
import { COMP_NO_LINE, LINE_ON_ITS_WAY, lineStatus, setupFinished, type LineInput, type LineStatusInput } from "../web/src/lib/line-status.js";
import { cantRecordLine } from "../web/src/lib/recording.js";

/** Second walk of 66fbe8d65 in the phone app (12-03): paid, creator and unpaid shops. Web and server only. */
const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");

const line = (overrides: Partial<LineInput> = {}, business: Partial<LineInput["business"]> = {}): LineInput => ({
  number: "+19415550100", mode: "overflow", confirmedAt: null, check: { status: "idle" },
  business: { everyCallOn: false, update: null, number: "+19415550199", ...business }, ...overrides,
});
const pending = (billing: string, paid: boolean): LineStatusInput => ({ preview: false, viewer: { status: "pending_activation" }, shop: { paused: false, pausedForBilling: false }, billing: { status: billing }, paid });

describe("A. never 'add your card' to a shop that paid (walk 12-03, a false thing to say about money)", () => {
  it("paid, the line still being set up: on its way, in setup step 3's words", () => {
    for (const status of ["active", "trialing"]) {
      expect(lineStatus(pending(status, true))).toMatchObject({ label: "Setting up your line", detail: LINE_ON_ITS_WAY });
      expect(lineStatus(pending(status, false)).detail).toBe(LINE_ON_ITS_WAY);
    }
    // The complimentary review account never gets a number: no promise of one, and no card either ("paid" is true for it).
    for (const paid of [true, false]) {
      const comp = lineStatus(pending("comp", paid)).detail;
      expect(comp).toBe(COMP_NO_LINE);
      expect(comp).not.toMatch(/on its way|add your card/i);
    }
    expect(LINE_ON_ITS_WAY).toMatch(/^Your Call Otto number is on its way\./);
    expect(LINE_ON_ITS_WAY).not.toMatch(/card/i);
  });

  it("'Add your card' only while no card has gone in; a payment going through makes no claim either way", () => {
    for (const status of ["none", "not_started", "creator_ended"]) expect(lineStatus(pending(status, false)).detail).toBe("Add your card and your line turns on right away.");
    expect(lineStatus(pending("incomplete", false)).detail).toBe("Finish setup and your line turns on.");
    expect(lineStatus(pending("creator", true)).detail).toBe("Finish setup and your line turns on.");
    // The dashboard hands the whole model in, paid included (shell.tsx coverageStatus(dashboard)).
    expect(web("lib/line-status.ts")).toMatch(/paid\?: boolean/);
  });
});

describe("B. calendar connect in the phone app says the same thing everywhere, with no button that can't finish", () => {
  it("Calendar, Team and Settings › Calendar use the one note, and Google's sign-in only outside the app", () => {
    expect(CALENDAR_IN_BROWSER).toBe("Connect your calendar at callotto.co in a browser. It shows here once it’s connected.");
    for (const page of ["pages/calendar.tsx", "pages/team.tsx", "pages/settings-sections.tsx"]) {
      const source = web(page);
      expect(source, page).toContain("CALENDAR_IN_BROWSER");
      expect(source, page).not.toContain("Connect your calendar at callotto.co in a browser.");
    }
    // Each Google start link sits in the branch that isn't the app's.
    expect(web("pages/calendar.tsx")).toMatch(/isNativeApp\(\)\s*\?\s*<p[^\n]*CALENDAR_IN_BROWSER[^\n]*\n\s*:\s*<Button[^\n]*\/app\/integrations\/google\/start/);
    expect(web("pages/settings-sections.tsx")).toMatch(/isNativeApp\(\)\s*\?\s*<p[^\n]*CALENDAR_IN_BROWSER[^\n]*\n\s*:\s*<Button[^\n]*\/app\/integrations\/google\/start/);
    // Team: the owner's button (which jumped to Hours) and a teammate's both give way to the note in the app.
    expect(web("pages/team.tsx")).toContain("isNativeApp() && (member || !data.calendarConnected)");
  });
});

describe("D. the delete form's typed word: checked where the owner is, worded for the boxes on screen", () => {
  it("accepts DELETE in any case and spacing, like the server; names the first box only when there are two", () => {
    for (const typed of ["DELETE", "delete", "  Delete "]) expect(deleteConfirmed(typed)).toBe(true);
    for (const typed of ["", "DELET", "delete it", "DELETE!"]) expect(deleteConfirmed(typed)).toBe(false);
    expect(deleteConfirmProblem(true)).toBe("Type DELETE in the first box.");
    expect(deleteConfirmProblem(false)).toBe("Type DELETE in the box.");
  });

  it("stops the send before the page reloads, and a problem from the server is brought into view after the page's own move to the top", () => {
    const source = web("pages/settings-sections.tsx");
    expect(source).toContain('action="/app/account/delete" className="grid gap-4" onSubmit={checkConfirm}');
    expect(source).toContain("deleteBack === \"confirm\" ? deleteConfirmProblem(askPassword)");
    expect(source).not.toContain('confirm: "Type DELETE in the first box."');
    // SectionPage scrolls to the top in its own effect, which runs after this one: the move waits a frame.
    expect(source).toMatch(/const frame = requestAnimationFrame\(\(\) => \{\n\s*document\.getElementById\("delete-account"\)\?\.scrollIntoView/);
  });
});

describe("E. setup never says 'You're set' after Skip for now", () => {
  it("finished: forwarding works, or the line waits on approval with the business number saved", () => {
    expect(setupFinished(line({ confirmedAt: "2026-12-03T15:00:00.000Z", check: { status: "passed" } }))).toBe(true);
    expect(setupFinished(line({ number: null }))).toBe(true);
    // Skipped: no test yet with a line, or no business number while the line waits.
    expect(setupFinished(line())).toBe(false);
    expect(setupFinished(line({ number: null }, { number: null }))).toBe(false);
    expect(setupFinished(undefined)).toBe(false);
  });

  it("the done screen and its counter follow it", () => {
    const source = web("pages/start.tsx");
    expect(source).toContain("const done = step === \"done\" && setupFinished(dashboard.line)");
    expect(source).toContain("const notForwarding = !setupFinished(dashboard.line)");
  });
});

describe("G. the phone app's own words", () => {
  it("Say it never says 'browser' in the app", () => {
    expect(cantRecordLine(true)).not.toMatch(/browser/i);
    expect(cantRecordLine(false)).toBe("This browser can’t record. Type how it sounds.");
    expect(web("components/app/say-it.tsx")).not.toContain("This browser can’t record");
  });

  it("the Alerts row says whether this phone's notifications are on; a browser keeps the mobile", () => {
    expect(alertsRowSummary(true, "off")).toBe("Notifications off");
    expect(alertsRowSummary(true, "blocked")).toBe("Notifications off");
    expect(alertsRowSummary(true, "ready")).toBe("Notifications off");
    expect(alertsRowSummary(false, "on")).toBe("Notifications on");
    expect(alertsRowSummary(true, null)).toBe("Mobile saved");
    expect(alertsRowSummary(false, null)).toBe("No mobile yet");
  });
});
