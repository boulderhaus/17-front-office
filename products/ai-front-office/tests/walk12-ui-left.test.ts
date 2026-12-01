import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { panelRoom, scrollToShow } from "../web/src/lib/calendar-layout.js";
import { laterChoices } from "../web/src/lib/waiting.js";

/** Walk 12 verification walk: the Later menu on a phone and on an emergency, and the calendar's visit panel. */
const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");
const plain = (text: string) => text.replace(/[  ]/g, " ");
const TZ = "America/New_York";

describe("Later on an emergency offers only the quick reminders", () => {
  const at = (iso: string, emergency: boolean) => laterChoices(Date.parse(iso), TZ, "08:00", { emergency }).map((choice) => [choice.label, choice.minutes ?? null, plain(choice.at)]);
  it("never offers the next morning or tomorrow for a gas smell", () => {
    // 3 PM: an ordinary call also gets tomorrow at opening time; an emergency doesn't.
    expect(at("2026-11-30T20:00:00.000Z", false).map(([label]) => label)).toEqual(["Remind me in 1 hour", "Remind me in 4 hours", "Remind me tomorrow"]);
    expect(at("2026-11-30T20:00:00.000Z", true)).toEqual([["Remind me in 1 hour", 60, "4:00 PM"], ["Remind me in 4 hours", 240, "7:00 PM"]]);
    // 11:24 PM and 2 AM: an emergency can't wait for the morning, so both quick reminders stay, each with its time.
    expect(at("2026-12-01T04:24:00.000Z", true)).toEqual([["Remind me in 1 hour", 60, "Tue 12:24 AM"], ["Remind me in 4 hours", 240, "Tue 3:24 AM"]]);
    expect(at("2026-12-01T07:00:00.000Z", true)).toEqual([["Remind me in 1 hour", 60, "3:00 AM"], ["Remind me in 4 hours", 240, "6:00 AM"]]);
    for (const iso of ["2026-11-30T13:00:00.000Z", "2026-11-30T20:00:00.000Z", "2026-12-01T04:24:00.000Z", "2026-12-01T09:10:00.000Z"]) {
      const choices = laterChoices(Date.parse(iso), TZ, "08:00", { emergency: true });
      expect(choices.every((choice) => choice.minutes !== undefined && choice.until === undefined)).toBe(true);
      expect(choices.map((choice) => choice.label).join(" ")).not.toMatch(/morning|tomorrow/i);
    }
  });
  it("uses the call's own emergency for the Later menu and the Done question's quick picks", () => {
    const today = web("pages/today.tsx");
    expect(today).toContain("laterChoices(Date.now(), tz, dashboard?.shop.opensAt, { emergency: Boolean(call?.emergency?.emergency) })");
    expect(today).toContain("laterPicks: later.choices(call),");
    expect(today).toContain("...later.choices(call).map((choice) => ({ label: choice.label, detail: choice.at,");
    expect(today).toContain('menu: laterMenu(later, call, (minutes, options) => void run("snooze", minutes, options)');
    expect(today).toContain('items={laterMenu(later, call, (minutes, options) => void act(task.callId, "snooze", minutes, {}, options)');
    // Pick a time is still offered last.
    expect(today).toContain('{ label: "Pick a time…", onSelect: pick }');
  });
});

describe("Later's menu keeps a gutter from the phone's edge", () => {
  it("is pushed 16px in from the screen's edge", () => {
    expect(web("components/app/call-parts.tsx")).toContain('<DropdownMenuContent align="end" collisionPadding={16} className="w-72 max-w-[calc(100vw-2rem)]">');
  });
});

describe("Calendar: an open visit's panel leaves the controls and the visit in view", () => {
  it("starts under the controls and says how much of the grid it would cover", () => {
    // 1280px: controls end at 169.5px, the calendar's right edge is at 1248px, the panel is 400px wide.
    expect(panelRoom({ controlsBottom: 169.5, calendarRight: 1248, viewportWidth: 1280, panelWidth: 400 })).toEqual({ top: 186, right: 384 });
    // Controls scrolled away: the panel runs from the top.
    expect(panelRoom({ controlsBottom: -40, calendarRight: 1248, viewportWidth: 1280, panelWidth: 400 }).top).toBe(0);
    // A screen wide enough that the calendar ends left of the panel gives up nothing.
    expect(panelRoom({ controlsBottom: 169.5, calendarRight: 1400, viewportWidth: 2200, panelWidth: 400 }).right).toBe(0);
  });
  it("scrolls the week sideways only when the opened day is out of view", () => {
    const frame = { scrollLeft: 0, width: 512, gutter: 48 };
    // Sat (the 7th day, 112px columns) is off to the right: scroll until its right edge shows.
    expect(scrollToShow({ left: 48 + 6 * 112, width: 112 }, frame)).toBe(48 + 7 * 112 - 512);
    // Tue is in view: no jump.
    expect(scrollToShow({ left: 48 + 2 * 112, width: 112 }, frame)).toBeNull();
    // Sun, after scrolling right: back to the left, past the hours column.
    expect(scrollToShow({ left: 48, width: 112 }, { ...frame, scrollLeft: 300 })).toBe(0);
  });
  it("keeps days readable beside the panel and moves the panel under the controls", () => {
    const calendar = web("pages/calendar.tsx");
    expect(calendar).toContain('minmax(${sideways && !single ? "7rem" : "0"}, 1fr)');
    expect(calendar).toContain('const sideways = view === "week" && Boolean(selected && room?.right)');
    expect(calendar).toContain("sideways={sideways}");
    // A swipe on the sideways week scrolls it; it doesn't change weeks (and close the panel).
    expect(calendar).toContain("if (!start || !point || sideways) return");
    expect(calendar).toContain('style={room && selected && view !== "month" ? { marginRight: room.right } : undefined}');
    expect(calendar).toContain("style={room ? { top: room.top } : undefined}");
    expect(calendar).toContain("data-[side=right]:h-auto data-[side=right]:w-[400px] data-[side=right]:sm:max-w-[400px]");
    // Still not modal: another visit opens with one click.
    expect(calendar).toContain('<Sheet open={Boolean(selected)} onOpenChange={(open) => { if (!open) close() }} modal={false}>');
  });
});
