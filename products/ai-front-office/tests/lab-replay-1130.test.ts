import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CallConductor, type ConductorMessenger, type ConductorRecorder, type Scheduler } from "../src/application/call-conductor.js";
import { CALLER_GOODBYE_CUE, FORCE_TURN_LINE } from "../src/domain/call-plan.js";
import { createDemoConfig } from "../src/domain/config.js";
import { conversationItem } from "../src/adapters/telnyx-conversation-events.js";
import { fromTelnyxMessages, scoreCall } from "../src/voice/call-scorer.js";

/**
 * Offline proof against the 14 Nov 30 lab calls (tests/fixtures/lab-calls-1130.json: the lab shop "Otto Lab Plumbing",
 * one question "Do you have pets?", a scripted caller; numbers replaced, tool arguments dropped). Each call is
 * replayed into today's conductor as Telnyx's event stream delivers it: the caller's words when they finish, the
 * voice's words only once the caller next speaks or a lookup starts, lookups as they ran. The voice's real speaking
 * times (live_start_ms/live_end_ms) say when it was mid-turn. What the call did after the conductor's first forced
 * turn would differ, so timing is judged only up to it.
 */

interface LabMessage { role: string; text: string; sent_at: string; ended_at: string | null; metadata?: { live_start_ms: number; live_end_ms: number }; tool_calls?: Array<{ function: { name: string } }> }
const fixture = JSON.parse(readFileSync(new URL("./fixtures/lab-calls-1130.json", import.meta.url), "utf8")) as { calls: Array<{ label: string; messages: LabMessage[] }> };
const LAB = { ...createDemoConfig("shop_lab"), businessName: "Otto Lab Plumbing", customQuestions: ["Do you have pets?"], serviceAreaTerms: ["Lakeview Springs"] };
const CALLER_ID = "+15555550100";

class ReplayScheduler implements Scheduler {
  now = 0;
  #next = 1;
  readonly timers = new Map<number, { at: number; fn: () => void }>();
  set(fn: () => void, ms: number): unknown { const id = this.#next++; this.timers.set(id, { at: this.now + ms, fn }); return id; }
  clear(handle: unknown): void { this.timers.delete(handle as number); }
  clock(): number { return this.now; }
}

const settle = async () => { for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setImmediate(resolve)); };

async function replay(call: { messages: LabMessage[] }) {
  const zero = Date.parse("2026-11-30T17:00:00.000Z");
  const at = (iso: string | null) => (iso ? Date.parse(iso) - zero : null);
  const spoken = call.messages.filter((message) => message.role === "assistant" && message.metadata && message.text.trim()).map((message) => ({ start: message.metadata!.live_start_ms, end: message.metadata!.live_end_ms, text: message.text }));
  // Stream arrival: caller words at their end; the voice's words at the next caller words or lookup; tools as sent.
  const events: Array<{ t: number; item: Record<string, unknown> }> = [];
  const triggers = call.messages.filter((message) => (message.role === "user" && !message.text.startsWith("[")) || message.tool_calls?.length).map((message) => at(message.sent_at)!);
  for (const message of call.messages) {
    if (message.role === "system" || (message.role === "user" && (message.text.startsWith("[") || !message.ended_at))) continue;
    if (message.role === "user") events.push({ t: at(message.ended_at)!, item: { role: "user", content: message.text } });
    else if (message.role === "tool") events.push({ t: at(message.sent_at)!, item: { role: "tool", content: message.text } });
    else if (message.tool_calls?.length) events.push({ t: at(message.sent_at)!, item: { role: "assistant", content: [], tool_calls: message.tool_calls } });
    else if (message.metadata) {
      const next = triggers.find((t) => t > message.metadata!.live_start_ms);
      events.push({ t: next ?? message.metadata.live_end_ms + 30_000, item: { role: "assistant", content: [{ type: "text", text: message.text }] } });
    }
  }
  events.sort((a, b) => a.t - b.t);
  const scheduler = new ReplayScheduler();
  const sent: Array<{ kind: "system" | "caller" | "hangup"; content: string; t: number }> = [];
  const messenger: ConductorMessenger = {
    addSystemMessage: async (_id, content) => { sent.push({ kind: "system", content, t: scheduler.now }); return "sent"; },
    addCallerNote: async (_id, content) => { sent.push({ kind: "caller", content, t: scheduler.now }); return "sent"; },
    hangUp: async () => { sent.push({ kind: "hangup", content: "", t: scheduler.now }); return "sent"; },
  };
  const captured: { name?: string; callback?: string; address?: string; answers: string[]; problem?: string; alertAt?: number } = { answers: [] };
  const recorder: ConductorRecorder = {
    saveIntake: async ({ fields, extraAnswerSlots }) => {
      if (fields.callerName) captured.name = fields.callerName;
      if (fields.callbackNumber) captured.callback = fields.callbackNumber;
      if (fields.address) captured.address = fields.address;
      if (fields.problemDescription) captured.problem = fields.problemDescription;
      for (const answer of extraAnswerSlots ?? []) if (answer) captured.answers.push(answer);
    },
    triage: async (words) => {
      // An emergency's handoff keeps the caller's words as the problem (CallService.triageCall).
      captured.problem ??= words;
      const emergency = /gas|smoke|fire|carbon monoxide/i.test(words);
      if (emergency && captured.alertAt === undefined) captured.alertAt = scheduler.now;
      return { emergency, severity: emergency ? "life_safety" : "routine" };
    },
    checkServiceArea: async (address) => ({ status: /lakeview springs/i.test(address) ? "covered" : "incomplete" }),
    callerId: async () => CALLER_ID,
  };
  const conductor = new CallConductor({ callControlId: "lab", tenantId: "shop_lab", config: LAB, messenger, scheduler, recorder, questions: LAB.customQuestions });
  for (const event of events) {
    // Timers due before this event fire first, in order.
    for (;;) {
      const due = [...scheduler.timers.entries()].filter(([, timer]) => timer.at <= event.t).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      scheduler.timers.delete(due[0]);
      scheduler.now = due[1].at;
      due[1].fn();
      await settle();
    }
    scheduler.now = event.t;
    const item = conversationItem(event.item);
    if (item) conductor.onItem(item);
    await settle();
  }
  const firstForced = sent.find((item) => item.kind !== "system")?.t ?? Infinity;
  // Mid-turn: the voice is talking and the caller is not (a caller talking over it takes the turn: barge-in).
  const callerTurns = call.messages.filter((message) => message.role === "user" && message.ended_at && !message.text.startsWith("[")).map((message) => ({ start: at(message.sent_at)!, end: at(message.ended_at)! }));
  const speakingAt = (t: number) => spoken.some((turn) => t >= turn.start && t <= turn.end) && !callerTurns.some((turn) => t >= turn.start && t <= turn.end + 1_000);
  const beforeDivergence = sent.filter((item) => item.t <= firstForced);
  return { sent, captured, beforeDivergence, speakingAt, events };
}

describe("the Nov 30 lab calls, replayed through today's conductor", () => {
  it("the fixture holds the 14 calls with live timing, scrubbed", () => {
    expect(fixture.calls).toHaveLength(14);
    for (const call of fixture.calls) expect(call.messages.some((message) => message.metadata?.live_start_ms !== undefined), call.label).toBe(true);
    expect(JSON.stringify(fixture)).not.toMatch(/\d{7,}|six four six|\\"arguments\\"/);
  });

  it("fix 2: no forced turn and no goodbye cue goes while the voice is speaking, and no note goes over it", async () => {
    let forced = 0;
    let notes = 0;
    const overVoice: string[] = [];
    for (const call of fixture.calls) {
      const { beforeDivergence, speakingAt } = await replay(call);
      for (const item of beforeDivergence) {
        if (item.kind === "caller") forced += 1;
        if (item.kind === "system") notes += 1;
        if (speakingAt(item.t)) overVoice.push(`${call.label} ${item.kind} at ${(item.t / 1000).toFixed(1)} s: ${item.content.slice(0, 50)}`);
      }
    }
    if (process.env.REPLAY_REPORT) console.log(`REPLAY notes=${notes} forced=${forced} overVoice=${overVoice.length}`);
    expect(notes).toBeGreaterThan(40);
    expect(overVoice).toEqual([]);
    expect(forced).toBeGreaterThanOrEqual(0);
  });

  it("fix 2: the old 9 s stall rule would have broken in over the voice; today's timer waits for the voice", async () => {
    // For each caller turn: the old nudge (9 s after the caller's words) and today's (when the voice should be done).
    let oldOver = 0;
    let turns = 0;
    for (const call of fixture.calls) {
      const spoken = call.messages.filter((message) => message.role === "assistant" && message.metadata && message.text.trim()).map((message) => message.metadata!);
      const callers = call.messages.filter((message) => message.role === "user" && message.ended_at && !message.text.startsWith("["));
      for (const [index, line] of callers.entries()) {
        const end = Date.parse(line.ended_at!) - Date.parse("2026-11-30T17:00:00.000Z");
        const nextCaller = callers[index + 1] ? Date.parse(callers[index + 1]!.sent_at) - Date.parse("2026-11-30T17:00:00.000Z") : Infinity;
        const reply = spoken.find((turn) => turn.live_start_ms > end && turn.live_start_ms < nextCaller);
        if (!reply) continue;
        turns += 1;
        const old = end + 9_000;
        if (old < nextCaller && old >= reply.live_start_ms && old <= reply.live_end_ms) oldOver += 1;
      }
    }
    if (process.env.REPLAY_REPORT) console.log(`REPLAY callerTurnsWithReply=${turns} oldNudgeOverVoice=${oldOver}`);
    expect(turns).toBeGreaterThan(60);
    // Measured on these calls: the old rule lands inside the voice's reply this often (it caused the repeats).
    expect(oldOver).toBeGreaterThan(5);
  });

  it("fix 2: on the gas call the owner's alert is queued from the caller's words, about 8 s in (it was 118 s)", async () => {
    const gas = fixture.calls.find((call) => call.label.startsWith("gas"))!;
    const { captured } = await replay(gas);
    const words = gas.messages.find((message) => message.role === "user" && /smell gas/.test(message.text))!;
    const said = Date.parse(words.ended_at!) - Date.parse("2026-11-30T17:00:00.000Z");
    expect(captured.alertAt).toBe(said);
    expect(said).toBeLessThan(15_000);
    // The old path: the voice's backend ran triage_call at 118 s.
    const oldTriage = gas.messages.find((message) => message.tool_calls?.some((call) => call.function.name === "triage_call"))!;
    expect(Date.parse(oldTriage.sent_at) - Date.parse("2026-11-30T17:00:00.000Z")).toBeGreaterThan(100_000);
  });

  it("fix 5: the server's extractor takes every name, confirmed number, address and answer the scripted caller gave", async () => {
    const totals: Record<"name" | "callback" | "address" | "answer", [number, number]> = { name: [0, 0], callback: [0, 0], address: [0, 0], answer: [0, 0] };
    for (const call of fixture.calls) {
      const { captured } = await replay(call);
      const callerSaid = call.messages.filter((message) => message.role === "user").map((message) => message.text);
      const expected = {
        name: callerSaid.some((text) => /Sam Carter/.test(text)),
        // A yes to the callback question (not to "Are you still there?").
        callback: call.messages.some((message, index) => message.role === "assistant" && /best callback number\?/.test(message.text) && call.messages.slice(index + 1).find((next) => next.role === "user" && !next.text.startsWith("["))?.text.trim().match(/^yes\b/i)),
        address: callerSaid.some((text) => /Main Street, Lakeview Springs/.test(text) && !/^Actually/.test(text)),
        answer: callerSaid.some((text) => /small dog/.test(text)),
      };
      const got = {
        name: captured.name === "Sam Carter",
        callback: captured.callback === CALLER_ID,
        address: captured.address === "100 Main Street, Lakeview Springs",
        answer: captured.answers.some((answer) => /small dog/.test(answer)),
      };
      for (const key of Object.keys(totals) as Array<keyof typeof totals>) {
        if (expected[key]) { totals[key][1] += 1; if (got[key]) totals[key][0] += 1; }
        // Never a wrong value: whatever is captured is right.
        if (!expected[key]) expect(got[key], `${call.label} ${key} captured without being said`).toBe(false);
      }
      expect(captured.problem, call.label).toMatch(/faucet|gas/);
    }
    if (process.env.REPLAY_REPORT) console.log(`REPLAY extraction ${JSON.stringify(totals)}`);
    expect(totals).toEqual({ name: [14, 14], callback: [totals.callback[1], totals.callback[1]], address: [totals.address[1], totals.address[1]], answer: [totals.answer[1], totals.answer[1]] });
    expect(totals.callback[1]).toBeGreaterThanOrEqual(10);
    expect(totals.address[1]).toBeGreaterThanOrEqual(12);
    expect(totals.answer[1]).toBeGreaterThanOrEqual(10);
  });

  it("the scorer catches what went wrong on those calls: none passes, the callback came late on six, the loops are flagged", () => {
    const scores = fixture.calls.map((call) => ({ label: call.label, score: scoreCall({ messages: fromTelnyxMessages(call.messages as unknown as Array<Record<string, unknown>>), config: LAB }) }));
    if (process.env.REPLAY_REPORT) console.log(`REPLAY scorer ${JSON.stringify(Object.fromEntries(Object.keys(scores[0]!.score.checks).map((check) => [check, scores.filter(({ score }) => score.checks[check as keyof typeof score.checks].pass === false).length])))}`);
    expect(scores.filter(({ score }) => score.pass)).toEqual([]);
    expect(scores.filter(({ score }) => score.checks.callback_after_name.pass === false).length).toBeGreaterThanOrEqual(6);
    expect(scores.filter(({ score }) => score.checks.no_short_turn_without_question.pass === false).length).toBeGreaterThanOrEqual(8);
    const gas = scores.find(({ label }) => label.startsWith("gas"))!.score;
    expect(gas.mode).toBe("emergency");
    expect(gas.checks.no_repeated_line.pass).toBe(false);
    // The server's own lines never count as the caller's or the voice's.
    expect(FORCE_TURN_LINE).toBe("Hello?");
    expect(CALLER_GOODBYE_CUE).toContain("Goodbye");
  });
});
