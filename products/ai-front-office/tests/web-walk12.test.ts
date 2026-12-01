import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hiddenVisits, openingMinutes } from "../web/src/lib/calendar-layout.js";
import { jobColumns } from "../web/src/lib/jobs.js";
import { navEntries } from "../web/src/lib/nav.js";
import { releaseStuckPage } from "../web/src/lib/overlay.js";
import { recordingState } from "../web/src/lib/recording.js";
import { backLabel, backWhen, laterChoices, laterHint, laterThen, nextRefreshAt, ownerGetsTexts, quietWords, refreshDelay } from "../web/src/lib/waiting.js";
import type { ApiCall, ApiDashboard, ApiTask } from "../web/src/lib/types.js";

// derive.ts uses the web app's own import style, so it is loaded at run time (as tests/support/live-shop.ts does).
interface Derived { nowMs: number; actionable: ApiTask[]; snoozed: ApiTask[]; handled: ApiTask[]; callsById: Map<string, ApiCall> }
async function deriveLib() {
  const specifier: string = "../web/src/lib/derive.ts";
  return await import(specifier) as { derive: (data: ApiDashboard) => Derived; urgency: (task: ApiTask | undefined, call: ApiCall | undefined, nowMs?: number) => { label: string } };
}
const web = (path: string): string => readFileSync(new URL(`../web/src/${path}`, import.meta.url), "utf8");
const plain = (text: string) => text.replace(/[  ]/g, " ");
const TZ = "America/New_York";
// Monday Nov 30, 9:33 PM in New York: the owner's walk was at night.
const NOW = Date.parse("2026-12-01T02:33:00.000Z");

describe("B1. the calendar shows the whole day and the current time (walk 12)", () => {
  it("opens on the first visit in view however late it is, on now when both fit, else an hour above now, else at 7 AM", () => {
    // Round 2: at 9:33 PM the grid opened on the red line and hid that day's 9 AM visit; a week looked empty.
    expect(openingMinutes({ hasToday: true, nowMinutes: 21 * 60 + 33, visitMinutes: [9 * 60, 13 * 60 + 30], viewMinutes: 590 })).toBe(8 * 60 + 30);
    // Early in the day, with the first visit still ahead and room for both: an hour above now, so the line shows too.
    expect(openingMinutes({ hasToday: true, nowMinutes: 7 * 60 + 30, visitMinutes: [9 * 60, 16 * 60], viewMinutes: 590 })).toBe(6 * 60 + 30);
    // ...but not when that would push the first visit out of the frame.
    expect(openingMinutes({ hasToday: true, nowMinutes: 6 * 60, visitMinutes: [17 * 60], viewMinutes: 590 })).toBe(16 * 60 + 30);
    expect(openingMinutes({ hasToday: true, nowMinutes: 20, visitMinutes: [] })).toBe(0);
    expect(openingMinutes({ hasToday: true, nowMinutes: 21 * 60 + 33, visitMinutes: [] })).toBe(20 * 60 + 33);
    expect(openingMinutes({ hasToday: false, nowMinutes: 21 * 60, visitMinutes: [14 * 60, 8 * 60 + 30] })).toBe(8 * 60);
    expect(openingMinutes({ hasToday: false, nowMinutes: 21 * 60, visitMinutes: [] })).toBe(7 * 60);
  });
  it("names the visits a scrolled frame hides, nearest first, so a week never looks empty", () => {
    // Visits at 100px, 400px and 900px; the frame shows 300px to 800px.
    expect(hiddenVisits([900, 100, 400], 300, 500)).toEqual({ above: [100], below: [900] });
    // A visit whose time line is in view counts as shown; one just past the bottom edge does not.
    expect(hiddenVisits([290, 790], 300, 500)).toEqual({ above: [], below: [790] });
    expect(hiddenVisits([200, 50, 1200, 1000], 300, 500)).toEqual({ above: [200, 50], below: [1000, 1200] });
    const calendar = web("pages/calendar.tsx");
    expect(calendar).toContain('data-testid={`more-${direction === "up" ? "above" : "below"}`}');
    expect(calendar).toContain('{count} more {count === 1 ? "visit" : "visits"} {direction === "up" ? "above" : "below"}');
  });
  it("runs midnight to midnight and always draws today's line", () => {
    const calendar = web("pages/calendar.tsx");
    // Walk 13: a computer still runs midnight to midnight; a phone's Day shows the shop's hours, always stretched to the
    // now line on today (dayWindow, tested in walk13-owner-feedback), with "Show all 24 hours" one tap away.
    expect(calendar).toContain("const { first, last } = full ? { first: 0, last: 24 } : dayWindow({ ...fit!, visitMinutes: shown.map((visit) => visit.minutes), nowMinutes: days.includes(today) ? nowMinutes : null, block: 90 })");
    expect(calendar).not.toContain("Math.min(7,");
    expect(calendar).not.toContain("Math.max(19,");
    expect(calendar).toContain('{day === today && (\n              <span aria-hidden data-testid="now-line"');
    expect(calendar).toContain("overflow-y-auto");
  });
});

describe("B2. the asked-for time says what's left to do", () => {
  it("uses the owner's words in the legend", () => {
    const calendar = web("pages/calendar.tsx");
    expect(calendar).toContain("Your caller asked for this time. You still need to call to confirm, then you can mark it booked.");
    expect(calendar).not.toContain("You call to confirm, then mark it Booked.");
  });
});

describe("B3. the menu opens on the first tap after Back and Forward", () => {
  const page = (open: boolean, pointer = "none", locked = true) => {
    const attributes = new Set(locked ? ["data-scroll-locked"] : []);
    return {
      querySelector: (selector: string) => (open && selector.includes('[data-state="open"]') ? {} : null),
      body: { style: { pointerEvents: pointer }, hasAttribute: (name: string) => attributes.has(name), removeAttribute: (name: string) => void attributes.delete(name) },
      attributes,
    };
  };
  it("frees a page left blocked by a dialog that is gone, and never one with a dialog open", () => {
    const stuck = page(false);
    expect(releaseStuckPage(stuck)).toBe(true);
    expect(stuck.body.style.pointerEvents).toBe("");
    expect(stuck.attributes.has("data-scroll-locked")).toBe(false);
    const open = page(true);
    expect(releaseStuckPage(open)).toBe(false);
    expect(open.body.style.pointerEvents).toBe("none");
    expect(releaseStuckPage(page(false, "", false))).toBe(false);
  });
  it("closes the drawer on every history move, and the menu button only ever opens it", () => {
    const shell = web("components/app/shell.tsx");
    expect(shell).toContain("useEffect(() => setMenu(false), [location.key])");
    expect(shell).toContain('window.addEventListener("pageshow", onShow)');
    expect(shell).toContain('window.addEventListener("popstate", settle)');
    expect(shell).toContain("onClick={(event) => { event.preventDefault(); releaseStuckPage(document); setMenu(true) }}");
    expect(shell.match(/data-closed:pointer-events-none/g)).toHaveLength(2);
    // The Done question never stays over the page Back went to.
    expect(web("components/app/outcome-dialog.tsx")).toContain("useEffect(() => { if (current) close() }, [key])");
  });
});

describe("B4. Done and Later on the call page say what they do", () => {
  it("offers Later as reminders with the time each brings the call back", () => {
    // Walk 12 round 2 (P7, D17): at 9:33 PM nothing lands in the night; "tomorrow" is the shop's opening time.
    expect(laterChoices(NOW, TZ).map((choice) => [choice.label, choice.minutes, choice.until, plain(choice.at)])).toEqual([
      ["Remind me tomorrow", undefined, "2026-12-01T13:00:00.000Z", "Tue 8:00 AM"],
    ]);
  });
  it("says it moves to Waiting and comes back, and texts only when texts reach the owner", () => {
    expect(laterHint(true)).toBe("Moves to Waiting. It comes back to Needs reply at the time you pick, and we text you.");
    expect(laterHint(false)).toBe("Moves to Waiting. It comes back to Needs reply at the time you pick.");
    expect(laterThen(true)).toBe("Then it comes back to Needs reply, and we text you.");
    expect(laterThen(false)).toBe("Then it comes back to Needs reply.");
    expect(ownerGetsTexts({ role: "owner", alertsOn: true, textsLive: true })).toBe(true);
    expect(ownerGetsTexts({ role: "owner", alertsOn: false, textsLive: true })).toBe(false);
    expect(ownerGetsTexts({ role: "owner", alertsOn: true, textsLive: false })).toBe(false);
    expect(ownerGetsTexts({ role: "member", alertsOn: true, textsLive: true })).toBe(false);
    for (const line of [laterHint(true), laterThen(true)]) expect(line).not.toMatch(/—/);
  });
  it("puts the call's details first, then Done and Later, with no 'After the call' label", () => {
    const call = web("pages/call.tsx");
    // Walk 12 round 2 (D4, P10): Done and Later right after the details, before Otto's path, the recording and the transcript.
    const order = ["<ActionBar call={call} reachNote", "<Facts rows={facts} />", "<StatusBar actions={tiles(", "<CallPathCard", "<Recording url=", "<Transcript call={call} />", "Alerts we sent you"].map((marker) => call.indexOf(marker));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(web("components/app/call-parts.tsx")).not.toContain("After the call<");
    expect(web("components/app/call-parts.tsx")).toContain("Done takes it off your list. Later brings it back at a time you pick.");
  });
});

describe("B5. a call without a playable recording says so plainly", () => {
  it("plays only what the server serves", () => {
    expect([200, 206].map(recordingState)).toEqual(["ready", "ready"]);
    expect([404, 410, 416, 502, 503, 500].map(recordingState)).toEqual(["none", "none", "none", "none", "none", "none"]);
    const call = web("pages/call.tsx");
    expect(call).toContain("No recording for this call");
    expect(call).toContain('onError={() => setState("none")}');
  });
});

describe("B6. Calls never says 'all caught up' while a call is waiting", () => {
  it("names what's waiting and when it comes back", () => {
    expect(quietWords([], NOW, TZ).title).toBe("You’re all caught up.");
    expect(plain(quietWords(["2026-12-01T03:18:00.000Z"], NOW, TZ).text)).toBe("1 call is waiting. It comes back here in 45 min.");
    expect(plain(quietWords(["2026-12-01T04:18:00.000Z"], NOW, TZ).text)).toBe("1 call is waiting. It comes back here at 11:18 PM.");
    const two = quietWords(["2026-12-01T14:00:00.000Z", "2026-12-01T03:18:00.000Z"], NOW, TZ);
    expect(two.title).toBe("Nothing needs a reply right now.");
    expect(plain(two.text)).toBe("2 calls are waiting. The next comes back here in 45 min.");
  });
  it("says when a waiting call is back in the fewest words", () => {
    // Under an hour away: minutes (walk 12 round 2, D17: "Back tomorrow at 12:08 AM" read as a day away).
    expect(plain(backWhen("2026-12-01T03:18:00.000Z", NOW, TZ))).toBe("in 45 min");
    expect(plain(backWhen("2026-12-01T04:18:00.000Z", NOW, TZ))).toBe("at 11:18 PM");
    expect(plain(backWhen("2026-12-01T14:00:00.000Z", NOW, TZ))).toBe("tomorrow at 9:00 AM");
    expect(plain(backWhen("2026-12-03T14:00:00.000Z", NOW, TZ))).toBe("Thu at 9:00 AM");
    expect(plain(backWhen("2026-12-10T14:00:00.000Z", NOW, TZ))).toBe("Dec 10 at 9:00 AM");
    expect(plain(backLabel("2026-12-01T14:00:00.000Z", NOW, TZ))).toBe("Back tomorrow at 9:00 AM");
  });
  const call = (id: string, phone: string): ApiCall => ({ id, phone, startedAt: "2026-11-30T20:00:00.000Z", outcome: "pending_confirmation", fields: { callerName: "Sample", requestedStart: null, problemDescription: "Sample" } } as unknown as ApiCall);
  const task = (callId: string, status: ApiTask["status"], dueAt: string): ApiTask => ({ id: `t-${callId}`, callId, priority: "normal", status, dueAt, reason: "Call back", completedAt: null, updatedAt: "2026-11-30T20:00:00.000Z", ownerOutcome: status === "snoozed" ? "callback_later" : null } as unknown as ApiTask);
  const dashboard = (tasks: ApiTask[], calls: ApiCall[]) => ({ now: new Date(NOW).toISOString(), shop: { timezone: TZ }, calls, tasks, usage: { countedCalls: 0, includedCalls: 60, fairUseCalls: null, extraCalls: 0 } } as unknown as ApiDashboard);
  it("counts a call whose Later time has passed in Needs reply, the same on Calls, the menu and Jobs", async () => {
    const { derive, urgency } = await deriveLib();
    const calls = [call("open", "+15555550101"), call("back", "+15555550102"), call("later", "+15555550103")];
    const tasks = [task("open", "open", "2026-11-30T20:15:00.000Z"), task("back", "snoozed", "2026-12-01T02:00:00.000Z"), task("later", "snoozed", "2026-12-01T03:18:00.000Z")];
    const d = derive(dashboard(tasks, calls));
    const columns = jobColumns({ callsById: d.callsById, actionable: d.actionable, snoozed: d.snoozed, handled: d.handled, nowMs: d.nowMs, date: (value) => value });
    const badge = navEntries({ base: "/app", preview: false, member: false, attention: d.actionable.length })[0]!.badge;
    expect([d.actionable.length, badge, columns[0]!.cards.length]).toEqual([2, 2, 2]);
    expect([d.snoozed.length, columns[1]!.cards.length]).toEqual([1, 1]);
    // Its badge reads Call back once it is back, Waiting before.
    expect(urgency(tasks[1], calls[1], NOW).label).toBe("Call back");
    expect(urgency(tasks[2], calls[2], NOW).label).toBe("Waiting");
  });
  it("shows Waiting on Calls, and the empty Needs reply and panel use the same words", () => {
    const today = web("pages/today.tsx");
    expect(today).toContain('<SectionTitle id="waiting" title="Waiting" count={waiting.length} />');
    expect(today).toContain("<Empty image={d.snoozed.length === 0} title={quiet.title} text={quiet.text} />");
    expect(today).toContain("caughtUp={caughtUp ? quiet : undefined}");
    expect(today).not.toContain('title="You’re all caught up."');
  });
  it("loads again when the next waiting call is due, by this device's clock, at least 5 seconds apart", () => {
    const tasks = [{ status: "snoozed", dueAt: "2026-12-01T03:18:00.000Z" }, { status: "snoozed", dueAt: "2026-12-01T02:00:00.000Z" }, { status: "open", dueAt: "2026-12-01T02:40:00.000Z" }];
    const at = nextRefreshAt(tasks, NOW)!;
    expect(at).toBe(Date.parse("2026-12-01T03:18:01.000Z"));
    expect(refreshDelay(at, NOW)).toBe(45 * 60_000 + 1000);
    // Data loaded 40 or 50 minutes before this page opened: the timer counts from now, not from then.
    expect(refreshDelay(at, NOW + 40 * 60_000)).toBe(5 * 60_000 + 1000);
    expect(refreshDelay(at, NOW + 50 * 60_000)).toBe(5000);
    // "Tomorrow" (24 hours) still gets its timer.
    expect(refreshDelay(nextRefreshAt([{ status: "snoozed", dueAt: new Date(NOW + 86_400_000).toISOString() }], NOW)!, NOW)).toBe(86_401_000);
    expect(refreshDelay(Date.parse("2027-02-01T03:18:00.000Z"), NOW)).toBeNull();
    expect(nextRefreshAt([], NOW)).toBeNull();
  });
});

describe("B7. the Jobs board says when, on every card", () => {
  const c = (id: string, outcome = "pending_confirmation", requestedStart: string | null = null) => ({ id, startedAt: "2026-11-30T20:00:00.000Z", outcome, fields: { requestedStart } });
  const t = (callId: string, dueAt = "2026-12-01T03:18:00.000Z", ownerOutcome: string | null = null) => ({ callId, priority: "normal", dueAt, completedAt: "2026-11-27T04:46:00.000Z", updatedAt: "2026-11-27T04:46:00.000Z", ownerOutcome });
  it("says when a waiting call comes back, and what each Done date is", () => {
    const calls = [c("w"), c("v", "booked", "2026-11-30T21:00:00.000Z"), c("h")];
    const columns = jobColumns({ callsById: new Map(calls.map((one) => [one.id, one])), actionable: [], snoozed: [t("w")], handled: [t("h", undefined, "handled")], nowMs: NOW, date: () => "Nov 30", back: (value) => backLabel(value, NOW, TZ) });
    expect(plain(columns[1]!.cards[0]!.when)).toBe("Back in 45 min");
    // Without the words for it: still "Back" first, never a bare date.
    const bare = jobColumns({ callsById: new Map([["w", c("w")]]), actionable: [], snoozed: [t("w")], handled: [], nowMs: NOW, date: () => "Dec 1" });
    expect(bare[1]!.cards[0]!.when).toBe("Back Dec 1");
    // Walk 13: a past visit shows its time alone ("Visit" on every card was too long); a closed call still says "Done".
    expect(columns[3]!.cards.map((card) => [card.call.id, card.whenLabel, card.showLabel ?? false])).toEqual([["v", "Visit", false], ["h", "Done", true]]);
  });
  it("gives a computer card's problem two lines and lets its time wrap", () => {
    const jobs = web("pages/jobs.tsx");
    expect(jobs).toContain('<p className="line-clamp-2 text-sm text-foreground/80">');
    expect(jobs).toContain("<When card={card} wrap />");
  });
});
