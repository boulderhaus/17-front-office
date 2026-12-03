import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { clockMinutes, dayWindow, layoutVisits, minSpanFor, VISIT_MIN_SPAN } from "../web/src/lib/calendar-layout.js";
import { shortDay, shortWhen } from "../web/src/lib/format.js";
import { jobColumns } from "../web/src/lib/jobs.js";
import { ownerTextDraft } from "../src/domain/owner-text-draft.js";
import { shortBackLabel } from "../web/src/lib/waiting.js";

/** Walk 13 (owner's iPhone walk, Dec 1): Calls cards, confirm by text, status pills, call page buttons, Done sheet, calendar, Jobs. */
const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");
const draftFor = (input: { callerName?: string | null; problem?: string | null; category?: string | null; shop?: string; outcome?: "booked" | "handoff_queued"; requestedStart?: string | null; task?: { status: string } | null; emergency?: boolean }) => ownerTextDraft({
  shop: input.shop ?? "Sample Plumbing", timeZone: "America/New_York", now: new Date("2026-11-30T15:00:00.000Z"), phone: "+15555550142",
  booking: null, task: input.task ?? null,
  call: { outcome: input.outcome ?? "handoff_queued", durationSeconds: 90, emergency: input.emergency ? { emergency: true, severity: "life_safety", category: "gas", confidence: 0.9, evidence: ["gas"], immediateInstruction: "Leave now" } as never : null,
    fields: { callerName: input.callerName ?? null, companyName: null, callbackNumber: "+15555550142", address: "12 Elm St, Springfield, IL", serviceCategory: input.category ?? null, serviceCategoryConfidence: 0.9, problemDescription: input.problem ?? "", equipmentDetails: null, accessNotes: null, requestedStart: input.requestedStart ?? null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0.9 } },
})!.body;

const plain = (text: string) => text.replace(/[  ]/g, " ");
const TZ = "America/New_York";
// Tue Dec 1 2026, 5:00 PM in New York.
const NOW = Date.parse("2026-12-01T22:00:00.000Z");

describe("1. every Needs reply card is the same compact height", () => {
  const today = web("pages/today.tsx");
  it("cuts the summary to one line and keeps the time, calls and address on one line", () => {
    expect(today).toContain('<span className="truncate text-[15px] text-foreground/90">{call?.fields.problemDescription || task.reason}</span>');
    expect(today).not.toContain('line-clamp-2 text-[15px] text-foreground/90');
    expect(today).toContain('<span className="flex min-w-0 gap-x-4 overflow-hidden text-sm text-muted-foreground">');
    // The when never shrinks; the address gives way.
    expect(today).toContain("<Meta icon={<Clock />} keep>");
    expect(today).toContain("<Meta icon={<CalendarClock />} keep>");
  });
});

describe("2. a time the caller asked for can be confirmed by text", () => {
  it("drafts a text confirming the asked-for time, with no phone number in it (the server writes it now)", () => {
    const draft = draftFor({ callerName: "Morgan Sample", problem: "Wants a quote", requestedStart: "2026-12-02T15:00:00.000Z", task: { status: "open" } });
    expect(draft).toBe("Hi Morgan, this is Sample Plumbing. Confirming Wed 10am at 12 Elm St. Reply here if anything changes.");
    expect(draft).not.toMatch(/\d{3}[ -.)]*\d{3}[ -.]*\d{4}/);
    expect(draft).not.toContain("—");
    // A booked visit confirms too; no asked-for time still asks for one.
    expect(draftFor({ callerName: "Morgan", outcome: "booked", requestedStart: "2026-12-02T15:00:00.000Z" })).toContain("Confirming Wed 10am");
    expect(draftFor({ callerName: "Morgan", problem: "Wants a quote" })).toContain("When’s a good time");
  });
  it("puts Text beside Call on every card with a draft (the confirm-time card included), and the note says call or text", () => {
    const today = web("pages/today.tsx");
    const parts = web("components/app/call-parts.tsx");
    // Walk 12-02: every phone card with a draft, as on the call page, not only "Confirm time".
    expect(today).toContain('call?.textDraft && call.outcome !== "ignored_spam" ? textAction(call.textDraft) : null');
    expect(today).toContain('<MessageSquare /><span className="truncate">Text</span>');
    expect(parts).toContain("Call or text {name === \"The caller\" ? \"them\" : name} to confirm, then tap Done and pick Booked.");
    // The call page and panel: Text's draft asks about the asked-for time while it still needs confirming.
    for (const page of ["pages/call.tsx", "pages/today.tsx"]) expect(web(page)).toContain("confirming={confirmingTime(call, task)}");
  });
});

describe("3. status pills are a shade stronger", () => {
  it("uses the 100 fill and 300 ring for every tone, in one place", () => {
    const bits = web("components/app/bits.tsx");
    expect(bits).toContain('danger: "bg-red-100 text-red-700 ring-red-300"');
    expect(bits).toContain('warn: "bg-amber-100 text-amber-800 ring-amber-300"');
    expect(bits).toContain('good: "bg-emerald-100 text-emerald-800 ring-emerald-300"');
    expect(bits).toContain('neutral: "bg-stone-200/70 text-foreground/90 ring-stone-300"');
  });
});

describe("4. Change time and Reopen share the whole width", () => {
  it("lays two plain buttons out as an equal-width row", () => {
    const parts = web("components/app/call-parts.tsx");
    expect(parts).toContain("const pair = actions.length > 1 && actions.every((action) => !action.menu)");
    expect(parts).toContain('pair ? "grid auto-cols-fr grid-flow-col [&>*]:min-w-0" : "flex"');
  });
});

describe("5. the Done sheet's day and time boxes stay inside their card", () => {
  it("drops the iPhone's own box width and lets each box shrink to its column", () => {
    const dateInput = web("components/app/date-input.tsx");
    const dialog = web("components/app/outcome-dialog.tsx");
    expect(dateInput).toContain('export const PICKER_BOX = "block w-full min-w-0 appearance-none');
    expect(dateInput).toContain('cn("peer relative", PICKER_BOX,');
    expect(dialog.match(/<Input type="time" className=\{cn\("h-12 bg-card", PICKER_BOX\)\}/g)).toHaveLength(2);
    expect(dialog.match(/<label className="grid min-w-0 gap-1">/g)).toHaveLength(4);
  });
});

describe("6. a phone's calendar day needs little scrolling", () => {
  it("shows the shop's hours, stretched to every visit and the now line", () => {
    // Opens 8, closes 5: 7 AM to 6 PM.
    expect(dayWindow({ opens: 480, closes: 1020, visitMinutes: [], nowMinutes: null, block: 90 })).toEqual({ first: 7, last: 18 });
    // A 6:30 AM visit and a 7 PM visit: 6 AM to 9 PM (the 7 PM block runs 90 minutes).
    expect(dayWindow({ opens: 480, closes: 1020, visitMinutes: [390, 1140], nowMinutes: null, block: 90 })).toEqual({ first: 6, last: 21 });
    // 11:20 PM today: the now line is in view, to midnight.
    expect(dayWindow({ opens: 480, closes: 1020, visitMinutes: [], nowMinutes: 1400, block: 90 })).toEqual({ first: 7, last: 24 });
    expect(dayWindow({ opens: 480, closes: 1020, visitMinutes: [10], nowMinutes: 5, block: 90 })).toEqual({ first: 0, last: 18 });
    expect(clockMinutes("17:00", 0)).toBe(1020);
    expect(clockMinutes(undefined, 480)).toBe(480);
    expect(clockMinutes("5pm", 480)).toBe(480);
  });
  it("keeps a visit block tall enough for its time and name at a phone's shorter hours", () => {
    expect(minSpanFor(52)).toBe(VISIT_MIN_SPAN);
    expect(minSpanFor(40)).toBe(63);
    expect(minSpanFor(40, 3)).toBe(89);
    expect(layoutVisits([600, 655], 90, minSpanFor(40)).map((slot) => `${slot.lane}/${slot.lanes}`)).toEqual(["0/2", "1/2"]);
  });
  it("puts the controls in one row and the day in the page's own scroll", () => {
    const calendar = web("pages/calendar.tsx");
    expect(calendar).toContain("const PHONE_HOUR = 40");
    expect(calendar).toContain('fit={phone && view === "day" ? { opens: clockMinutes(dashboard.shop.opensAt, 8 * 60), closes: clockMinutes(dashboard.shop.closesAt, 17 * 60) } : undefined}');
    expect(calendar).toContain('className={cn(!fit && "max-h-[max(22rem,calc(100dvh-18rem))] overflow-y-auto")}');
    expect(calendar).toContain("Show all 24 hours");
    expect(calendar).toContain("<DropdownMenuRadioGroup value={view}");
    expect(calendar).toContain('{anchor !== today && <button type="button" onClick={() => go({ date: today })}');
    // The server says when booking hours end.
    expect(readFileSync(new URL("../src/http/owner-api-model.ts", import.meta.url), "utf8")).toContain("closesAt: c.bookableHours.weekdayEnd,");
  });
});

describe("7. Jobs cards say when in fewer words", () => {
  const at = (iso: string) => plain(shortWhen(iso, NOW, TZ));
  it("drops the minutes on the hour and names near days", () => {
    expect(at("2026-12-01T21:00:00.000Z")).toBe("Today 4 PM");
    expect(at("2026-12-02T16:00:00.000Z")).toBe("Tomorrow 11 AM");
    expect(at("2026-11-30T14:00:00.000Z")).toBe("Yesterday 9 AM");
    expect(at("2026-12-05T13:30:00.000Z")).toBe("Sat 8:30 AM");
    expect(at("2026-11-28T18:30:00.000Z")).toBe("Sat 1:30 PM");
    expect(at("2026-12-20T21:00:00.000Z")).toBe("Dec 20, 4 PM");
    expect(shortDay("2026-11-20T21:00:00.000Z", NOW, TZ)).toBe("Nov 20");
  });
  it("says when a waiting call comes back, short", () => {
    const back = (iso: string) => plain(shortBackLabel(iso, NOW, TZ, (value) => shortWhen(value, NOW, TZ)));
    expect(back("2026-12-01T22:45:00.000Z")).toBe("Back in 45 min");
    expect(back("2026-12-02T03:19:00.000Z")).toBe("Back at 10:19 PM");
    expect(back("2026-12-02T14:00:00.000Z")).toBe("Back tomorrow 9 AM");
    expect(back("2026-12-03T14:00:00.000Z")).toBe("Back Thu 9 AM");
  });
  it("shows a visit's time without the word Visit, and a closed call's day after Done", () => {
    const c = (id: string, outcome: string, requestedStart: string | null) => ({ id, startedAt: "2026-11-30T20:00:00.000Z", outcome, fields: { requestedStart } });
    const t = (callId: string) => ({ callId, priority: "normal", dueAt: "2026-12-01T03:18:00.000Z", completedAt: "2026-11-30T04:46:00.000Z", updatedAt: "2026-11-30T04:46:00.000Z", ownerOutcome: "handled" });
    const calls = [c("v", "booked", "2026-12-01T21:00:00.000Z"), c("b", "booked", "2026-12-02T16:00:00.000Z"), c("h", "pending_confirmation", null)];
    const columns = jobColumns({ callsById: new Map(calls.map((one) => [one.id, one])), actionable: [], snoozed: [], handled: [t("h")], nowMs: NOW, date: (iso) => plain(shortWhen(iso, NOW, TZ)), day: (iso) => shortDay(iso, NOW, TZ) });
    expect(columns[2]!.cards.map((card) => [card.when, card.showLabel ?? false])).toEqual([["Tomorrow 11 AM", false]]);
    expect(columns[3]!.cards.map((card) => [card.call.id, card.showLabel ? `${card.whenLabel} ${card.when}` : card.when])).toEqual([["v", "Today 4 PM"], ["h", "Done Sun"]]);
    const jobs = web("pages/jobs.tsx");
    expect(jobs).toContain("date: (iso) => shortWhen(iso, d.nowMs, d.tz), day: (iso) => shortDay(iso, d.nowMs, d.tz)");
  });
});
