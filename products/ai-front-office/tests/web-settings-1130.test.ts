import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MAX_DAYS_OFF as SERVER_MAX, MAX_DAYS_OFF_SPAN as SERVER_SPAN, parseDaysOff, slotTouchesDayOff } from "../src/domain/days-off.js";
import { addMonths, daysBetween, daysFromRanges, daysOffProblem, joinDaysOff, MAX_DAYS_OFF, MAX_DAYS_OFF_SPAN, monthWeeks, rangesFromDays, splitDaysOff, toggleDays } from "../web/src/lib/days-off.js";

const source = (file: string): string => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");

describe("Days off as a month calendar (walk 11-30)", () => {
  const today = "2026-11-30";

  it("matches the server's limits", () => {
    expect(MAX_DAYS_OFF).toBe(SERVER_MAX);
    expect(MAX_DAYS_OFF_SPAN).toBe(SERVER_SPAN);
  });

  it("single days stay single days (start = end); days in a row join into one entry", () => {
    let picked = new Set<string>();
    for (const day of ["2026-12-24", "2026-12-26", "2026-12-08", "2026-12-25"]) picked = toggleDays(picked, [day], today);
    const ranges = rangesFromDays(picked);
    expect(ranges).toEqual([{ start: "2026-12-08", end: "2026-12-08" }, { start: "2026-12-24", end: "2026-12-26" }]);
    expect(joinDaysOff(ranges)).toBe("2026-12-08\n2026-12-24..2026-12-26");
    // Tapping again clears it; the middle of a run splits it into two single days.
    picked = toggleDays(picked, ["2026-12-25"], today);
    expect(joinDaysOff(rangesFromDays(picked))).toBe("2026-12-08\n2026-12-24\n2026-12-26");
  });

  it("the saved text goes to the server unchanged and the booking check still sees each day", () => {
    const text = joinDaysOff(rangesFromDays(toggleDays(new Set(), ["2026-12-02"], today)));
    const stored = parseDaysOff(text, today);
    expect(stored).toEqual([{ start: "2026-12-02", end: "2026-12-02" }]);
    // 10 AM Eastern on Dec 2 is off; Dec 3 is not.
    expect(slotTouchesDayOff(new Date("2026-12-02T15:00:00Z"), new Date("2026-12-02T16:00:00Z"), "America/New_York", stored)).toBe(true);
    expect(slotTouchesDayOff(new Date("2026-12-03T15:00:00Z"), new Date("2026-12-03T16:00:00Z"), "America/New_York", stored)).toBe(false);
  });

  it("a run of days marks every day between two taps, either order, and doing it again clears them", () => {
    const run = daysBetween("2026-12-31", "2026-12-28");
    expect(run).toEqual(["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31"]);
    const on = toggleDays(new Set(["2026-12-29"]), run, today);
    expect(rangesFromDays(on)).toEqual([{ start: "2026-12-28", end: "2026-12-31" }]);
    expect(rangesFromDays(toggleDays(on, run, today))).toEqual([]);
  });

  it("never marks a past day, and reads saved ranges from today on", () => {
    expect([...toggleDays(new Set(), ["2026-11-29"], today)]).toEqual([]);
    const days = daysFromRanges(splitDaysOff("2026-11-28..2026-12-01\n2026-12-24"), today);
    expect([...days].sort()).toEqual(["2026-11-30", "2026-12-01", "2026-12-24"]);
    // Junk lines are skipped, never thrown on.
    expect([...daysFromRanges(splitDaysOff("not-a-date\n2026-12-05..2026-12-01"), today)]).toEqual([]);
  });

  it("splits a run longer than the server's longest stretch, and says when there are too many entries", () => {
    const long = daysBetween("2026-12-01", "2027-03-10");
    const ranges = rangesFromDays(long);
    expect(ranges).toHaveLength(2);
    expect(ranges[0]).toEqual({ start: "2026-12-01", end: "2027-03-02" });
    expect(() => parseDaysOff(joinDaysOff(ranges), today)).not.toThrow();
    // One tap is one day (walk 12): a long list of separate days fits, up to the server's cap.
    const scattered = rangesFromDays(Array.from({ length: MAX_DAYS_OFF + 1 }, (_, index) => daysBetween("2026-12-01", "2027-08-01")[index * 2]!));
    expect(scattered).toHaveLength(MAX_DAYS_OFF + 1);
    expect(daysOffProblem(scattered)).toContain(`more than ${MAX_DAYS_OFF}`);
    expect(daysOffProblem(scattered.slice(0, MAX_DAYS_OFF))).toBeNull();
    expect(() => parseDaysOff(joinDaysOff(scattered.slice(0, MAX_DAYS_OFF)), today)).not.toThrow();
  });

  it("lays out a month Sunday first, and moves between months", () => {
    const december = monthWeeks("2026-12");
    expect(december[0]).toEqual([null, null, "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"]);
    expect(december.every((week) => week.length === 7)).toBe(true);
    expect(december.flat().filter(Boolean)).toHaveLength(31);
    expect(addMonths("2026-12", 1)).toBe("2027-01");
    expect(addMonths("2027-01", -1)).toBe("2026-12");
  });

  it("the card is a calendar of day buttons with arrow keys, never the old first and last day boxes", () => {
    const sections = source("pages/settings-sections.tsx");
    const card = sections.slice(sections.indexOf("function DaysOffCard"), sections.indexOf("/* ---------------------------------------------------------------- Plan and billing */"));
    expect(card).toContain('role="grid"');
    expect(card).toContain("aria-pressed={off}");
    // Walk 12: one tap, one day. No "Several days in a row" mode.
    expect(card).not.toContain("Several days in a row");
    expect(card).toContain('ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7');
    expect(card).not.toContain("First day off");
    expect(card).not.toContain("Last day off");
    expect(sections).not.toContain("function DateInput");
  });
});

describe("Google Calendar card (walk 11-30)", () => {
  it("offers Connect only when not connected or Google stopped it; connected shows the account and Disconnect", () => {
    const sections = source("pages/settings-sections.tsx");
    const card = sections.slice(sections.indexOf('<SettingsCard title="Google Calendar">'), sections.indexOf('<SettingsCard title="Appointment hours"'));
    expect(card).toContain("<GoogleConnected account={i.googleAccount ?? null} />");
    expect(card).toContain('{i.googleNeedsReconnect ? "Connect it again" : "Connect Google Calendar"}');
    expect(sections).not.toContain(">Reconnect</a>");
    const connected = sections.slice(sections.indexOf("function GoogleConnected"), sections.indexOf("const dayLabel"));
    expect(connected).toContain('api("/api/app/integrations/google/disconnect"');
    expect(connected).toContain("Disconnect Google Calendar?");
    expect(connected).not.toContain("/app/integrations/google/start");
  });
});

describe("Alerts: the Home Screen is only for phone notifications (walk 11-30)", () => {
  it("says texts and emails need nothing, and the iPhone step is only for notifications", () => {
    const card = source("components/app/call-alerts.tsx");
    expect(card).toContain("Optional. Texts and emails don’t need it.");
    expect(card).toContain("For alerts on this phone, add Call Otto to your Home Screen");
    expect(card).toContain("Only for these alerts: iPhones show them only from a Home Screen app.");
    expect(card).toContain("Needs iOS 16.4 or newer.");
    expect(card).not.toContain("First, add Call Otto to your Home Screen");
  });

  it("puts phone notifications after texts and email on the Alerts page", () => {
    const sections = source("pages/settings-sections.tsx");
    const alerts = sections.slice(sections.indexOf("export function AlertsSection"), sections.indexOf("function HourOptions"));
    expect(alerts.indexOf("<CallAlertsCard")).toBeGreaterThan(alerts.indexOf('title="Email"'));
    expect(alerts).toContain('<NativeSelect {...bind("ownerWeeklyEmailHour")}><HourOptions /></NativeSelect>');
  });
});

describe("Settings switches in plain words (walk 11-30)", () => {
  it("uses short words a tradesperson reads at a glance", () => {
    const sections = source("pages/settings-sections.tsx");
    for (const old of ["Get a yes to your service-call fee", "A text for every new lead", "Weekend appointments", 'label="Morning recap"']) expect(sections).not.toContain(old);
    expect(sections).toContain("label={FEE_SWITCH_LABEL}");
    // Walk 12 (D23): the fee line says where Otto gets the fee (lib/call-steps feeHint, tested in walk12-x4).
    expect(sections).toContain("hint={fee.hint}");
    expect(sections).toContain('label="Text me about each new call"');
    expect(sections).toContain('label="Morning summary text"');
    expect(sections).toContain('label="Book weekends too"');
  });
});
