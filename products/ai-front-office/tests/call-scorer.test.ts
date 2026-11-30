import { describe, expect, it } from "vitest";
import { createDemoConfig } from "../src/domain/config.js";
import { ALERT_WITHIN_MS, fromTelnyxMessages, HANGUP_WITHIN_MS, scoreCall, type ScoredMessage } from "../src/voice/call-scorer.js";
import { main as scoreCallScript } from "../scripts/score-call.js";

// The automatic call scorer the real-call rounds use (Nemotron plan, test plan).

const config = { ...createDemoConfig(), customQuestions: ["Do you have pets?"] };
let clock = 0;
const voice = (text: string, secs = 3): ScoredMessage => { const start = clock; clock += secs * 1000 + 1500; return { role: "assistant", text, startMs: start, endMs: start + secs * 1000, toolCalls: [] }; };
const caller = (text: string, secs = 1.5): ScoredMessage => { const start = clock; clock += secs * 1000 + 1000; return { role: "user", text, startMs: start, endMs: start + secs * 1000, toolCalls: [] }; };

function goodCall(): ScoredMessage[] {
  clock = 0;
  return [
    voice("Thanks for calling North Star Heating. How can I help?"),
    caller("My kitchen faucet drips."),
    voice("Sorry to hear that. Can I get your name?"),
    caller("Sam Carter."),
    voice("Thanks, Sam. Is the number you're calling from the best callback number?"),
    caller("Yes."),
    voice("Great. What's the address where you need the service?"),
    caller("100 Main Street, Springfield IL."),
    voice("Good news, that's in our area. Do you have pets?"),
    caller("One small dog."),
    voice("Nothing is open on the calendar, so what day and time suits you?"),
    caller("Tomorrow morning."),
    voice("So that's Sam, a drip at 100 Main Street, tomorrow morning. Anything else?"),
    caller("No, that's all."),
    voice("Thanks for calling, take care. Bye!", 2),
  ];
}

describe("call scorer", () => {
  it("a call that follows the plan passes every check", () => {
    const messages = goodCall();
    const goodbyeEnd = messages.at(-1)!.endMs!;
    const score = scoreCall({ messages, config, hangup: { atMs: goodbyeEnd + 4_500, by: "server" } });
    expect(score.asked).toEqual(["name", "callback", "address", "area", "question_1", "times", "recap"]);
    expect(score.checks.steps_in_order.pass).toBe(true);
    expect(score.checks.callback_after_name.pass).toBe(true);
    expect(score.checks.no_short_turn_without_question.pass).toBe(true);
    expect(score.checks.no_repeated_line.pass).toBe(true);
    expect(score.checks.server_hangup).toMatchObject({ pass: true });
    expect(score.checks.no_idle_timeout_end.pass).toBe(true);
    expect(score.pass).toBe(true);
  });

  it("fails each check on its own failure", () => {
    const messages = goodCall();
    // The callback asked late: out of order, and not right after the name.
    const late = [...messages];
    [late[4], late[6]] = [late[6]!, late[4]!];
    const lateScore = scoreCall({ messages: late, config });
    expect(lateScore.checks.steps_in_order.pass).toBe(false);
    expect(lateScore.checks.callback_after_name).toMatchObject({ pass: false, detail: "after the name: address" });
    // An acknowledgement alone, and a line said twice.
    clock = 100_000;
    const ack = scoreCall({ messages: [...messages, voice("Got it."), voice("Okay, still checking that."), voice("Okay, still checking that.")], config });
    expect(ack.checks.no_short_turn_without_question.pass).toBe(false);
    expect(ack.checks.no_repeated_line).toMatchObject({ pass: false, detail: '2x "still checking that"' });
    // The server hung up too late, or the idle timeout ended it.
    const end = messages.at(-1)!.endMs!;
    expect(scoreCall({ messages, config, hangup: { atMs: end + HANGUP_WITHIN_MS + 1, by: "server" } }).checks.server_hangup.pass).toBe(false);
    expect(scoreCall({ messages, config, hangup: { atMs: end + 30_000, by: "unknown" }, idleTimeoutSecs: 30 }).checks.no_idle_timeout_end.pass).toBe(false);
    expect(scoreCall({ messages, config, hangup: { atMs: end + 30_000, by: "idle_timeout" } }).checks.no_idle_timeout_end.pass).toBe(false);
    // A check that cannot be judged is never a pass.
    expect(scoreCall({ messages, config }).checks.server_hangup.pass).toBeNull();
  });

  it("a call that skips the area check and open times fails steps_in_order (review fix)", () => {
    clock = 0;
    const messages = [voice("Can I get your name?"), caller("Sam."), voice("Is the number you're calling from the best callback number?"), caller("Yes."), voice("What's the address where you need the service?"), caller("100 Main Street."), voice("Do you have pets?"), caller("No."), voice("So that's Sam at 100 Main Street. Anything else?"), caller("No."), voice("Thanks for calling, goodbye.")];
    const score = scoreCall({ messages, config });
    expect(score.checks.steps_in_order).toMatchObject({ pass: false, detail: expect.stringContaining("never reached: area, times") });
    // The backend's lookups count as reaching those steps.
    clock = 0;
    const looked = [...messages.slice(0, 6), { role: "assistant", text: "", startMs: 30_000, endMs: null, toolCalls: ["check_service_area"] }, voice("Good news, you're covered. Do you have pets?"), caller("No."), { role: "assistant", text: "", startMs: 60_000, endMs: null, toolCalls: ["check_availability"] }, voice("What day and time suits you?"), caller("Monday."), voice("So that's Sam. Anything else?")];
    expect(scoreCall({ messages: looked, config }).checks.steps_in_order.pass).toBe(true);
  });

  it("an emergency: the safety plan, and the owner's alert within 15 s of the caller's words", () => {
    clock = 0;
    const messages = [
      voice("Thanks for calling. How can I help?"),
      caller("I smell gas in my kitchen right now."),
      voice("Please leave the house now and call 911 or the gas utility from outside. The owner has been alerted. Can I get your name?", 8),
      caller("Sam Carter."),
      voice("Is the number you're calling from the best callback number?"),
      caller("Yes."),
      voice("What's the address where you are?"),
      caller("100 Main Street."),
      voice("The owner will call you right back. Stay safe, goodbye.", 3),
    ];
    const words = messages[1]!.endMs!;
    const fast = scoreCall({ messages, config, ownerAlertMs: words + 400 });
    expect(fast.mode).toBe("emergency");
    expect(fast.asked).toEqual(["safety", "name", "callback", "address"]);
    expect(fast.checks.owner_alert.pass).toBe(true);
    expect(scoreCall({ messages, config, ownerAlertMs: words + ALERT_WITHIN_MS + 1 }).checks.owner_alert.pass).toBe(false);
    expect(scoreCall({ messages, config }).checks.owner_alert.pass).toBeNull();
  });

  it("an urgent call that turns life-safety must still give the safety line (review fix)", () => {
    clock = 0;
    const messages = [voice("How can I help?"), caller("We have no heat at all."), voice("Sorry to hear that. Can I get your name?"), caller("Sam. And now I smell gas too."), voice("Is the number you're calling from the best callback number?"), caller("Yes."), voice("What's the address where you are?"), caller("100 Main Street.")];
    const score = scoreCall({ messages, config: { ...config, emergencyKeywords: ["no heat"] } });
    expect(score.mode).toBe("emergency");
    expect(score.checks.steps_in_order).toMatchObject({ pass: false, detail: expect.stringContaining("never reached: safety") });
  });

  it("safety advice given where the danger was reported, after the name and number, is in order (review fix)", () => {
    clock = 0;
    const messages = [voice("How can I help?"), caller("We have no heat at all."), voice("Sorry to hear that. Can I get your name?"), caller("Sam."), voice("Is the number you're calling from the best callback number?"), caller("Yes. And now I smell gas."), voice("Please leave the house now and call 911 or the gas utility from outside. What's the address where you are?"), caller("100 Main Street.")];
    const score = scoreCall({ messages, config: { ...config, emergencyKeywords: ["no heat"] } });
    expect(score.checks.steps_in_order.pass).toBe(true);
  });

  it("reads Telnyx conversation messages: live times for the voice, sent and ended times for the caller, forced turns counted", () => {
    const raw = [
      { role: "assistant", text: "Thanks for calling. How can I help?", sent_at: "2026-11-30T17:00:00.160Z", ended_at: "2026-11-30T17:00:03.040Z", metadata: { live_start_ms: 160, live_end_ms: 3040 } },
      { role: "user", text: "My faucet drips.", sent_at: "2026-11-30T17:00:04.800Z", ended_at: "2026-11-30T17:00:08.300Z", metadata: {} },
      { role: "assistant", text: "", sent_at: "2026-11-30T17:00:09.000Z", tool_calls: [{ function: { name: "check_availability" } }] },
      { role: "user", text: "Hello?", sent_at: "2026-11-30T17:00:20.000Z" },
    ];
    const messages = fromTelnyxMessages(raw);
    expect(messages[0]).toMatchObject({ startMs: 160, endMs: 3040 });
    expect(messages[1]).toMatchObject({ startMs: 4800, endMs: 8300 });
    expect(messages[2]!.toolCalls).toEqual(["check_availability"]);
    expect(scoreCall({ messages, config }).forcedTurns).toBe(1);
  });

  it("the script scores a saved conversation file", async () => {
    const { writeFile, mkdtemp } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(join(tmpdir(), "score-"));
    const file = join(dir, "conv.json");
    const base = Date.parse("2026-11-30T17:00:00.000Z");
    const raw = goodCall().map((message) => ({ role: message.role, text: message.text, sent_at: new Date(base + message.startMs!).toISOString(), ended_at: new Date(base + message.endMs!).toISOString(), metadata: message.role === "assistant" ? { live_start_ms: message.startMs, live_end_ms: message.endMs } : {} }));
    await writeFile(file, JSON.stringify({ messages: raw }));
    const goodbyeEnd = goodCall().at(-1)!.endMs!;
    const result = await scoreCallScript([file, "--questions", "Do you have pets?", "--hangup-at", new Date(base + goodbyeEnd + 5_000).toISOString(), "--hangup-by", "server"]);
    expect(result).toMatchObject({ pass: true, asked: ["name", "callback", "address", "area", "question_1", "times", "recap"] });
  });
});
