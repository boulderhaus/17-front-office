import { describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { asTelnyxConversationEnded, parseTelnyxEnvelope, toTelnyxCallSummary } from "../src/adapters/telnyx.js";
import { conversationItem, handleConversation } from "../src/adapters/telnyx-conversation-events.js";
import {
  ACK_WORDS, AFTER_VOICE_GRACE_MS, CallConductor, HANGUP_AFTER_CALLER_DONE_MS, HANGUP_AFTER_CALLER_BYE_MS, HANGUP_AFTER_GOODBYE_ITEM_MS, HANGUP_AFTER_GOODBYE_MS, HANGUP_AFTER_HEARD_GOODBYE_MS,
  STEER_HOLD_MS, TOOL_RESULT_MAX_MS, VOICE_TURN_MAX_MS, voiceDoneMs, type ConductorFacts, type ConductorMessenger, type ConductorRecorder, type Scheduler,
} from "../src/application/call-conductor.js";
import { CallService } from "../src/application/call-service.js";
import {
  buildCallPlan, CALLBACK_NUMBER_QUESTION, CALLBACK_QUESTION, CALLER_GOODBYE_CUE, CallPlanTracker, callerIsDone, EMERGENCY_ADDRESS_QUESTION, EMERGENCY_DONE_NOTE, FORCE_TURN_LINE, GOODBYE_LINE, isServerNote, MESSAGE_QUESTION, NAME_QUESTION,
  nextStepFromFacts, SERVER_NOTE_PREFIX, stepAskedBy, stepsReportedBy, steeringNote,
} from "../src/domain/call-plan.js";
import { createDemoConfig } from "../src/domain/config.js";
import type { BusinessConfig } from "../src/domain/models.js";
import { conversationEventsToken, conversationEventsUrl } from "../src/voice/conversation-events-url.js";
import { buildShopAssistantPayload, rollbackFields, S2S_USER_IDLE_TIMEOUT_SECONDS, speechToSpeechSettings } from "../src/voice/voice-mode.js";

const PETS = "Do you have pets?";
const CALLER_ID = "+15555550100";
const shop = (overrides: Partial<BusinessConfig> = {}): BusinessConfig => ({ ...createDemoConfig("shop_conductor"), customQuestions: [PETS], ...overrides });

/** Timers the test runs by hand, in order. */
class ManualScheduler implements Scheduler {
  now = 0;
  #next = 1;
  readonly timers = new Map<number, { at: number; fn: () => void }>();
  set(fn: () => void, ms: number): unknown { const id = this.#next++; this.timers.set(id, { at: this.now + ms, fn }); return id; }
  clear(handle: unknown): void { this.timers.delete(handle as number); }
  clock(): number { return this.now; }
  async advance(ms: number): Promise<void> {
    const until = this.now + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].fn();
      await settle();
    }
    this.now = until;
  }
}

class RecordingMessenger implements ConductorMessenger {
  readonly sent: Array<{ kind: "system" | "caller" | "hangup"; content: string; trigger?: boolean; at: number }> = [];
  constructor(private readonly scheduler?: ManualScheduler) {}
  async addSystemMessage(_id: string, content: string, _command: string, options?: { triggerResponse?: boolean }) { this.sent.push({ kind: "system", content, trigger: options?.triggerResponse === true, at: this.scheduler?.now ?? 0 }); return "sent" as const; }
  async addCallerNote(_id: string, content: string) { this.sent.push({ kind: "caller", content, at: this.scheduler?.now ?? 0 }); return "sent" as const; }
  async hangUp() { this.sent.push({ kind: "hangup", content: "", at: this.scheduler?.now ?? 0 }); return "sent" as const; }
  last(kind: "system" | "caller" | "hangup") { return [...this.sent].reverse().find((item) => item.kind === kind); }
  all(kind: "system" | "caller" | "hangup") { return this.sent.filter((item) => item.kind === kind); }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
async function settle(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await flush();
}

/** A recorder that only remembers what it was asked. */
class FakeRecorder implements ConductorRecorder {
  readonly saves: Array<Parameters<ConductorRecorder["saveIntake"]>[0]> = [];
  readonly triaged: Array<{ words: string; at: number }> = [];
  readonly areas: string[] = [];
  constructor(private readonly scheduler: ManualScheduler, private readonly area: string = "covered") {}
  async saveIntake(input: Parameters<ConductorRecorder["saveIntake"]>[0]) { this.saves.push(input); }
  async triage(words: string) { this.triaged.push({ words, at: this.scheduler.now }); return { emergency: /gas|smoke|fire|carbon/i.test(words), severity: "routine" }; }
  async checkServiceArea(address: string) { this.areas.push(address); return { status: this.area }; }
  async callerId() { return CALLER_ID; }
  readonly raised: Array<string | null> = [];
  async raiseSafetyAlert(problem: string | null) { this.raised.push(problem); return true; }
}

function conductorFor(config = shop(), options: { recorder?: "fake" | "none"; area?: string; loadFacts?: () => Promise<ConductorFacts> } = {}) {
  const scheduler = new ManualScheduler();
  const messenger = new RecordingMessenger(scheduler);
  const logs: Array<Record<string, unknown>> = [];
  const recorder = options.recorder === "none" ? undefined : new FakeRecorder(scheduler, options.area);
  const conductor = new CallConductor({ callControlId: "v3:lab", tenantId: config.tenantId, config, messenger, scheduler, log: (entry) => logs.push(entry), ...(recorder ? { recorder } : {}), ...(options.loadFacts ? { loadFacts: options.loadFacts } : {}) });
  // The voice's words: the note is held a moment (STEER_HOLD_MS) in case a lookup follows; the caller then answers.
  const say = async (role: string, text: string, toolCalls?: string[]) => { conductor.onItem({ role, text, ...(toolCalls ? { toolCalls } : {}) }); await settle(); if (role === "assistant" && !toolCalls) await scheduler.advance(STEER_HOLD_MS); };
  return { conductor, scheduler, messenger, recorder: recorder!, logs, say };
}

const quoted = (text: string | undefined) => (text ? /"([^"]+)"/.exec(text)?.[1] ?? null : null);

describe("call plan", () => {
  it("lists the shop's steps in the instructions' order, the owner's questions in their words", () => {
    expect(buildCallPlan(shop()).map((step) => step.id)).toEqual(["name", "callback", "address", "area", "question_1", "times", "recap"]);
    expect(buildCallPlan(shop()).find((step) => step.id === "question_1")?.question).toBe(PETS);
    expect(buildCallPlan(shop({ callSteps: { askAddress: false } })).map((step) => step.id)).toEqual(["name", "callback", "question_1", "times", "recap"]);
    expect(buildCallPlan(shop({ callSteps: { offerTimes: false } })).map((step) => step.id)).toEqual(["name", "callback", "address", "area", "question_1", "recap"]);
    expect(buildCallPlan(shop(), "emergency", undefined, { lifeSafety: true }).map((step) => step.id)).toEqual(["safety", "name", "callback", "address"]);
    expect(buildCallPlan(shop(), "emergency").map((step) => step.id)).toEqual(["name", "callback", "address"]);
    // A caller who asked for a person: a message for the owner, then "Anything else?" (never "nothing else" unasked).
    expect(buildCallPlan(shop(), "human").map((step) => step.id)).toEqual(["name", "callback", "problem", "recap"]);
  });

  it("reads which step a turn asks and which lookups it reported", () => {
    const plan = buildCallPlan(shop());
    expect(stepAskedBy(plan, "We can help with that. Can I get your name?")).toBe("name");
    expect(stepAskedBy(plan, "Thanks, Sam. Is the number you're calling from the best callback number?")).toBe("callback");
    expect(stepAskedBy(plan, "What's the service address for the faucet repair?")).toBe("address");
    expect(stepAskedBy(plan, "Good news, that's in our service area. One quick question: do you have pets?")).toBe("question_1");
    expect(stepAskedBy(plan, "So that's Sam at 100 Main Street, a dripping faucet. Anything else?")).toBe("recap");
    expect(stepAskedBy(plan, "Got it, thanks.")).toBeNull();
    expect(stepsReportedBy(plan, "Good news, 100 Main Street is in our service area.")).toEqual(["area"]);
    expect(stepsReportedBy(buildCallPlan(shop(), "emergency", undefined, { lifeSafety: true }), "Please leave the house now and call 911.")).toEqual(["safety"]);
    expect(callerIsDone("No, that's all.")).toBe(true);
    expect(callerIsDone("Nope, thanks, bye.")).toBe(true);
    expect(callerIsDone("Yes, how much is the visit?")).toBe(false);
  });

  it("switches to the safety plan the moment the caller reports gas, and drops the owner's questions", () => {
    const tracker = new CallPlanTracker(shop());
    tracker.onAssistant("Thanks for calling. How can I help?");
    tracker.onCaller("I smell gas in my kitchen right now.");
    expect(tracker.mode).toBe("emergency");
    expect(tracker.next()?.id).toBe("safety");
    expect(tracker.plan.some((step) => step.id === "question_1" || step.id === "times")).toBe(false);
  });

  it("a caller's question, a bare \"Hello?\" or a filler never answers the step asked before it", () => {
    const tracker = new CallPlanTracker(shop());
    tracker.onAssistant("Can I get your name?");
    tracker.onCaller("How much do you charge for a visit?");
    tracker.onCaller("Hello?");
    tracker.onCaller("Silent waiting.");
    expect(tracker.done.has("name")).toBe(false);
    tracker.onCaller("Sam Carter.");
    expect(tracker.done.has("name")).toBe(true);
  });

  it("server facts mark steps done; a caller ID alone never counts as the callback number", () => {
    const tracker = new CallPlanTracker(shop());
    tracker.applyFacts({ fields: { callerName: "Sam", address: "100 Main St", extraAnswers: [{ question: PETS, answer: "a dog" }] }, toolEvents: [{ tool: "coverage.check", result: "success", metadata: {} }] });
    expect([...tracker.done].sort()).toEqual(["address", "area", "name", "question_1"]);
    expect(tracker.next()?.id).toBe("callback");
  });

  it("notes are OFFICE system context for one step, never a caller line, never two steps, never \"say exactly\"", () => {
    const callback = buildCallPlan(shop()).find((step) => step.id === "callback")!;
    expect(steeringNote(callback)).toBe(`OFFICE: next, ask the caller: "${CALLBACK_QUESTION}"`);
    expect(steeringNote(null)).toBe(`OFFICE: The caller has nothing else. Say: "${GOODBYE_LINE}"`);
    const safety = buildCallPlan(shop(), "emergency", undefined, { lifeSafety: true })[0]!;
    expect(steeringNote(safety)).toBe("OFFICE: in your very next words, tell the caller to leave the building now and call 911 or the gas utility from outside, and say the owner has been alerted.");
    for (const note of [steeringNote(callback), steeringNote(null), steeringNote(safety)]) {
      expect(note).not.toMatch(/say exactly|When they have answered that|hangup|\[Otto system note/i);
    }
    // The forced turn, the goodbye cue and old notes stay out of the transcript.
    expect(isServerNote(FORCE_TURN_LINE)).toBe(true);
    expect(isServerNote(CALLER_GOODBYE_CUE)).toBe(true);
    expect(isServerNote(`${SERVER_NOTE_PREFIX}, not the caller: x]`)).toBe(true);
    expect(isServerNote("Sam Carter.")).toBe(false);
  });
});

describe("fix 2: conductor timing and nudges", () => {
  it("the Nov 30 call: after the caller's name the voice went quiet; the OFFICE note named the callback, then a forced turn", async () => {
    const { scheduler, messenger, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    expect(messenger.last("system")).toMatchObject({ trigger: false, content: `OFFICE: next, ask the caller: "${NAME_QUESTION}"` });
    await say("user", "My hot water is out, I need help fixing it ASAP.");
    await say("assistant", "We can help with that. Can I get your name?");
    // While the caller answers, the voice is told the next step: one step, as system context.
    expect(messenger.last("system")).toMatchObject({ trigger: false, content: `OFFICE: next, ask the caller: "${CALLBACK_QUESTION}"` });
    const notes = messenger.all("system").length;
    await say("user", "Yeah. Brock.");
    // The stall timer runs from when the voice should have finished its next turn, never from the caller's words.
    const due = voiceDoneMs(ACK_WORDS + CALLBACK_QUESTION.split(" ").length);
    expect(due).toBeGreaterThan(9_000);
    await scheduler.advance(due - 1);
    expect(messenger.last("caller")).toBeUndefined();
    await scheduler.advance(1);
    // The step did not change: no second note, only the forced turn, which is a plain caller line.
    expect(messenger.all("system")).toHaveLength(notes);
    expect(messenger.last("caller")!.content).toBe(FORCE_TURN_LINE);
    expect(messenger.sent.some((item) => item.content.includes("[Otto system note"))).toBe(false);
  });

  it("never sends over the voice: while it speaks nothing goes, and the silence is timed from its end", async () => {
    const { conductor, scheduler, messenger, say } = conductorFor();
    await say("assistant", "Can I get your name?");
    await say("user", "Sam Carter.");
    conductor.onVoiceTurn("start");
    await scheduler.advance(VOICE_TURN_MAX_MS - 1);
    expect(messenger.all("caller")).toHaveLength(0);
    conductor.onVoiceTurn("text", "Thanks, Sam.");
    conductor.onVoiceTurn("end");
    await scheduler.advance(AFTER_VOICE_GRACE_MS + 1_999);
    expect(messenger.all("caller")).toHaveLength(0);
    await scheduler.advance(1);
    expect(messenger.last("caller")!.content).toBe(FORCE_TURN_LINE);
  });

  it("a voice turn whose end never comes is taken as over, so a lost frame never stalls the call", async () => {
    const { conductor, scheduler, messenger, say } = conductorFor();
    await say("assistant", "Can I get your name?");
    await say("user", "Sam Carter.");
    conductor.onVoiceTurn("start");
    await scheduler.advance(VOICE_TURN_MAX_MS);
    expect(messenger.last("caller")!.content).toBe(FORCE_TURN_LINE);
  });

  it("the caller's own \"Hello?\" is not silence: it never counts toward closing the call", async () => {
    const { scheduler, messenger, say } = conductorFor();
    await say("assistant", "Can I get your name?");
    await say("user", "Sam Carter.");
    for (let round = 0; round < 4; round += 1) {
      await scheduler.advance(voiceDoneMs(ACK_WORDS + 12));
      // Our forced turn comes back on the stream, then the caller says "Hello?" themselves.
      if (messenger.last("caller")?.content === FORCE_TURN_LINE) await say("user", FORCE_TURN_LINE);
      await say("user", FORCE_TURN_LINE);
    }
    expect(messenger.all("caller").some((item) => item.content === CALLER_GOODBYE_CUE)).toBe(false);
  });

  it("a note is never sent while the voice is still talking: its words followed at once by a lookup drop the note", async () => {
    const { conductor, scheduler, messenger } = conductorFor();
    conductor.onItem({ role: "assistant", text: "Got it. A slow kitchen faucet drip, we can help. Can I get your name?" });
    conductor.onItem({ role: "assistant", text: "", toolCalls: ["check_availability"] });
    await scheduler.advance(STEER_HOLD_MS * 4);
    expect(messenger.all("system")).toHaveLength(0);
  });

  it("re-sends a note only when the step changes", async () => {
    const { messenger, say } = conductorFor();
    await say("assistant", "Can I get your name?");
    await say("user", "Hello?");
    await say("assistant", "Sorry, can I get your name?");
    await say("user", "Um.");
    await say("assistant", "Can I get your name, please?");
    expect(messenger.all("system").map((item) => item.content)).toEqual([`OFFICE: next, ask the caller: "${CALLBACK_QUESTION}"`]);
  });

  it("a caller who goes silent gets two forced turns, then the goodbye and the server's hang-up", async () => {
    const { scheduler, messenger, say } = conductorFor();
    await say("assistant", "Can I get your name?");
    await say("user", "Sam Carter.");
    await scheduler.advance(60_000);
    const callerLines = messenger.all("caller").map((item) => item.content);
    expect(callerLines).toEqual([FORCE_TURN_LINE, FORCE_TURN_LINE, CALLER_GOODBYE_CUE]);
    expect(messenger.all("system").some((item) => item.content === `OFFICE: the caller has gone quiet, say: "${GOODBYE_LINE}"`)).toBe(true);
    const cue = messenger.all("caller")[2]!;
    expect(messenger.last("hangup")!.at - cue.at).toBe(HANGUP_AFTER_GOODBYE_MS);
    // The whole schedule ends well inside Telnyx's idle timeout counted from the caller's last words, so it holds
    // whether or not Telnyx restarts its clock for an injected "Hello?" (unconfirmed: Telnyx ticket question 5).
    expect(messenger.last("hangup")!.at + 15_000).toBeLessThan(S2S_USER_IDLE_TIMEOUT_SECONDS * 1000);
  });

  it("never breaks a silence while a lookup runs, and waits for the voice to speak its result", async () => {
    const { scheduler, messenger, say } = conductorFor();
    await say("user", "My faucet drips.");
    await say("assistant", "", ["check_availability"]);
    // Lab results came back within 0.1 to 0.8 s; nothing goes for far longer than that.
    await scheduler.advance(TOOL_RESULT_MAX_MS - 1);
    expect(messenger.last("caller")).toBeUndefined();
    const result = { status: "available", slots: [{}], spokenSummary: "I have tomorrow at 9 AM or Thursday at 1 PM." };
    await say("tool", JSON.stringify(result));
    await scheduler.advance(voiceDoneMs(15) - 1);
    expect(messenger.last("caller")).toBeUndefined();
    await scheduler.advance(1);
    expect(messenger.last("caller")!.content).toBe(FORCE_TURN_LINE);
  });

  it("an emergency: the owner is alerted from the caller's words at once, and the next note is the safety line", async () => {
    const { conductor, scheduler, messenger, recorder, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    scheduler.now = 7_900;
    await say("user", "I smell gas in my kitchen right now and I'm scared.");
    expect(conductor.tracker.mode).toBe("emergency");
    expect(recorder.triaged).toEqual([{ words: "I smell gas in my kitchen right now and I'm scared.", at: 7_900 }]);
    expect(messenger.last("system")!.content).toContain("call 911 or the gas utility");
    expect(messenger.last("system")!.content).toContain("owner has been alerted");
    expect(messenger.sent.some((item) => /schedule|open times|address where you need/.test(item.content))).toBe(false);
  });

  it("loop guard: a line said twice stops the nudging and moves the plan on; in an emergency, a second loop closes with the owner alerted", async () => {
    const { conductor, scheduler, messenger, logs, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "I smell gas in my kitchen right now.");
    await say("assistant", "Please leave the building right now and call 911 or the gas utility from outside.");
    await say("user", "I will.");
    await say("assistant", "Do that, and I'll be here when you're ready.");
    await say("user", "I will.");
    await say("assistant", "Do that, and I'll be here when you're ready.");
    expect(logs.filter((entry) => entry.event === "conductor_loop")).toHaveLength(1);
    // Moved on: the name, with "do not repeat that".
    expect(messenger.last("system")!.content).toBe(`OFFICE: do not repeat that. Next, ask the caller: "${NAME_QUESTION}"`);
    await say("user", "I will.");
    await say("assistant", "Do that, and I'll be here when you're ready.");
    expect(conductor.phase).toBe("closing");
    expect(messenger.last("system")!.content).toContain("will call you right back");
    await scheduler.advance(60_000);
    expect(messenger.last("caller")!.content).toBe(CALLER_GOODBYE_CUE);
    expect(messenger.last("hangup")).toBeDefined();
    // No forced "Hello?" over the loop.
    expect(messenger.all("caller").filter((item) => item.content === FORCE_TURN_LINE)).toHaveLength(0);
  });

  it("an urgent call that turns life-safety alerts again, so the record and the owner get the escalation (review fix)", async () => {
    const config = shop({ emergencyKeywords: ["burst pipe"] });
    const { conductor, recorder, say } = conductorFor(config);
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "There is a burst pipe in the basement.");
    expect(conductor.tracker.mode).toBe("emergency");
    await say("user", "And now I smell gas too.");
    expect(conductor.tracker.lifeSafety).toBe(true);
    expect(recorder.triaged.map((item) => item.words)).toEqual(["There is a burst pipe in the basement.", "And now I smell gas too."]);
  });

  it("after a loop, the silence still counts: a quiet caller is said goodbye to and the server hangs up (review fix)", async () => {
    const { scheduler, messenger, say } = conductorFor();
    await say("assistant", "I will be here whenever you're ready.");
    await say("assistant", "I will be here whenever you're ready.");
    await scheduler.advance(90_000);
    expect(messenger.all("caller").map((item) => item.content)).toEqual([CALLER_GOODBYE_CUE]);
    expect(messenger.last("hangup")).toBeDefined();
  });

  it("an alert that could not be queued is tried again on the caller's next words (review fix)", async () => {
    const scheduler = new ManualScheduler();
    const messenger = new RecordingMessenger(scheduler);
    const tries: string[] = [];
    const recorder: ConductorRecorder = {
      saveIntake: async () => undefined, checkServiceArea: async () => null, callerId: async () => CALLER_ID,
      triage: async (words) => { tries.push(words); if (tries.length === 1) throw new Error("database down"); return { emergency: true, severity: "life_safety" }; },
    };
    const conductor = new CallConductor({ callControlId: "v3:lab", tenantId: "shop_conductor", config: shop(), messenger, scheduler, recorder });
    conductor.onItem({ role: "user", text: "I smell gas in the kitchen." });
    await settle();
    conductor.onItem({ role: "user", text: "Okay, I'm outside now." });
    await settle();
    conductor.onItem({ role: "user", text: "Sam Carter." });
    await settle();
    // Retried with the words that raised it, not the small talk after (a later "I'm outside" is no emergency).
    expect(tries).toEqual(["I smell gas in the kitchen.", "I smell gas in the kitchen."]);
  });

  it("danger reported while an urgent alert is still being queued is alerted right after it (review fix)", async () => {
    const scheduler = new ManualScheduler();
    const messenger = new RecordingMessenger(scheduler);
    const tries: string[] = [];
    let release: () => void = () => undefined;
    const recorder: ConductorRecorder = {
      saveIntake: async () => undefined, checkServiceArea: async () => null, callerId: async () => CALLER_ID,
      triage: async (words) => { tries.push(words); if (tries.length === 1) await new Promise<void>((resolve) => { release = resolve; }); return { emergency: true, severity: /gas/.test(words) ? "life_safety" : "urgent" }; },
    };
    const conductor = new CallConductor({ callControlId: "v3:lab", tenantId: "shop_conductor", config: shop({ emergencyKeywords: ["burst pipe"] }), messenger, scheduler, recorder });
    conductor.onItem({ role: "user", text: "There is a burst pipe in the basement." });
    await settle();
    conductor.onItem({ role: "user", text: "And now I smell gas too." });
    await settle();
    // Another turn while the first alert is still pending never overwrites the gas report.
    conductor.onItem({ role: "user", text: "Sam Carter." });
    await settle();
    expect(tries).toEqual(["There is a burst pipe in the basement."]);
    release();
    await settle();
    expect(tries).toEqual(["There is a burst pipe in the basement.", "And now I smell gas too."]);
  });

  it("a life-safety escalation that failed is retried on the caller's next words (review fix)", async () => {
    const scheduler = new ManualScheduler();
    const messenger = new RecordingMessenger(scheduler);
    const tries: string[] = [];
    const recorder: ConductorRecorder = {
      saveIntake: async () => undefined, checkServiceArea: async () => null, callerId: async () => CALLER_ID,
      triage: async (words) => { tries.push(words); if (tries.length === 2) throw new Error("database down"); return { emergency: true, severity: /gas/.test(words) ? "life_safety" : "urgent" }; },
    };
    const conductor = new CallConductor({ callControlId: "v3:lab", tenantId: "shop_conductor", config: shop({ emergencyKeywords: ["burst pipe"] }), messenger, scheduler, recorder });
    for (const words of ["There is a burst pipe in the basement.", "And now I smell gas too.", "Sam Carter.", "Yes."]) {
      conductor.onItem({ role: "user", text: words });
      await settle();
    }
    expect(tries).toEqual(["There is a burst pipe in the basement.", "And now I smell gas too.", "And now I smell gas too."]);
  });

  it("an emergency the record already shows, with no alert from the conductor, is alerted from the caller's danger words (review fix)", async () => {
    const { conductor, recorder, say } = conductorFor(shop(), {
      loadFacts: async () => ({ call: { id: "c1", fields: emptyFields(), emergency: { emergency: true, severity: "life_safety" } as never, billingDisposition: "billable" as never }, toolEvents: [], booked: false }),
    });
    await say("assistant", "Can I get your name?");
    await say("user", "Sam Carter.");
    expect(conductor.tracker.mode).toBe("emergency");
    expect(recorder.triaged).toEqual([]);
    await say("user", "I still smell gas, it's getting worse.");
    expect(recorder.triaged.map((item) => item.words)).toEqual(["I still smell gas, it's getting worse."]);
  });

  it("the caller's words drop a note still held from the voice's words, and a note never goes once the voice is talking (review fix)", async () => {
    const { conductor, scheduler, messenger } = conductorFor();
    conductor.tracker.done.add("name");
    conductor.onItem({ role: "assistant", text: CALLBACK_QUESTION });
    conductor.onItem({ role: "user", text: "No, use my cell." });
    await settle();
    await scheduler.advance(STEER_HOLD_MS * 2);
    expect(messenger.last("system")!.content).toBe(`OFFICE: next, ask the caller: "${CALLBACK_NUMBER_QUESTION}"`);
    const quiet = conductorFor();
    quiet.conductor.onItem({ role: "assistant", text: "Can I get your name?" });
    quiet.conductor.onVoiceTurn("start");
    await quiet.scheduler.advance(STEER_HOLD_MS * 2);
    expect(quiet.messenger.all("system")).toHaveLength(0);
  });

  it("an idle timeout past the conductor's whole silence schedule for the speaking voice: the server owns silence", () => {
    const env = { TELNYX_S2S_TENANT_IDS: [], TELNYX_S2S_MODEL: "nvidia/NVIDIA-NemotronLabs-VoiceChat-11B", TELNYX_S2S_VOICE: "NemotronVoiceChat.Aria", TELNYX_S2S_BACKEND_MODEL: "zai-org/GLM-5.3-Flash", TELNYX_VOICE_MODE: "speech_to_speech" as const, PUBLIC_BASE_URL: "https://callotto.example", TOOL_TOKEN: "t".repeat(32) };
    const s2s = buildShopAssistantPayload(shop(), "https://callotto.example", { speechToSpeech: speechToSpeechSettings(env) });
    expect((s2s.payload.telephony_settings as Record<string, unknown>).user_idle_timeout_secs).toBe(S2S_USER_IDLE_TIMEOUT_SECONDS);
    expect(S2S_USER_IDLE_TIMEOUT_SECONDS).toBe(75);
    const standard = buildShopAssistantPayload(shop(), "https://callotto.example", { speechToSpeech: speechToSpeechSettings({ ...env, TELNYX_VOICE_MODE: "standard" }) });
    expect((standard.payload.telephony_settings as Record<string, unknown>).user_idle_timeout_secs).toBe(10);
  });
});

describe("fix 4: the server owns the ending", () => {
  async function toRecap(config = shop({ customQuestions: [], callSteps: { askAddress: false, offerTimes: false } })) {
    const harness = conductorFor(config);
    await harness.say("assistant", "Can I get your name?");
    await harness.say("user", "Sam.");
    await harness.say("assistant", "Is the number you're calling from the best callback number?");
    await harness.say("user", "Yes.");
    await harness.say("assistant", "So Sam, the owner will call you back. Anything else?");
    return harness;
  }

  it("the caller is done: a quoted goodbye note, no caller-role cue, then the server's hang-up once the goodbye should be over", async () => {
    const { conductor, scheduler, messenger, say } = await toRecap();
    expect(messenger.last("system")!.content).toBe(`OFFICE: if the caller has nothing else, say: "${GOODBYE_LINE}"`);
    await say("user", "No, that's all.");
    expect(conductor.phase).toBe("goodbye");
    expect(messenger.last("system")!.content).toBe(`OFFICE: The caller has nothing else. Say: "${GOODBYE_LINE}"`);
    await scheduler.advance(HANGUP_AFTER_CALLER_DONE_MS - 1);
    expect(messenger.last("hangup")).toBeUndefined();
    await scheduler.advance(1);
    // Dec 1 lab call: the caller-role "Okay, that's everything. Goodbye." got "Are you still there?" 13 s later.
    expect(messenger.all("caller")).toHaveLength(0);
    expect(messenger.last("hangup")).toBeDefined();
    expect(conductor.phase).toBe("ended");
  });

  it("a goodbye back from the caller after the goodbye note hangs up shortly", async () => {
    const { scheduler, messenger, say } = await toRecap();
    await say("user", "No, that's all.");
    await scheduler.advance(4_000);
    await say("assistant", GOODBYE_LINE);
    await say("user", "Bye.");
    await scheduler.advance(HANGUP_AFTER_CALLER_BYE_MS);
    expect(messenger.last("hangup")).toBeDefined();
    expect(messenger.all("caller")).toHaveLength(0);
  });

  it("the voice's own goodbye, in its own words, is accepted: the hang-up waits for the caller's words, and comes on its own if none do", async () => {
    const { conductor, scheduler, messenger, say } = await toRecap();
    await say("user", "No, that's all.");
    // Its goodbye reaches the stream as the caller starts to talk: no hang-up until their words come.
    await say("assistant", "Great, thanks for calling, take care!");
    expect(conductor.phase).toBe("goodbye");
    // (say() already let STEER_HOLD_MS pass.)
    await scheduler.advance(HANGUP_AFTER_GOODBYE_ITEM_MS - STEER_HOLD_MS - 1);
    expect(messenger.last("hangup")).toBeUndefined();
    await scheduler.advance(1);
    expect(messenger.last("hangup")).toBeDefined();
    expect(HANGUP_AFTER_HEARD_GOODBYE_MS).toBeGreaterThanOrEqual(4_000);
    expect(HANGUP_AFTER_HEARD_GOODBYE_MS).toBeLessThanOrEqual(6_000);
    // No cue was needed.
    expect(messenger.all("caller")).toHaveLength(0);
  });

  it("a caller who starts a long \"one more thing\" right after the voice's goodbye is never hung up mid-sentence (probe P2)", async () => {
    const { conductor, scheduler, messenger, say } = await toRecap();
    await say("user", "No, that's all.");
    // The voice's goodbye item arrives the moment the caller starts talking; their 7 s sentence lands after.
    await say("assistant", "Thanks for calling, take care!");
    await scheduler.advance(7_000);
    expect(messenger.last("hangup")).toBeUndefined();
    await say("user", "Oh wait, one more thing, my neighbor also wants a quote for her water heater, can you tell me what that costs?");
    expect(conductor.phase).toBe("intake");
    await scheduler.advance(HANGUP_AFTER_GOODBYE_ITEM_MS);
    expect(messenger.last("hangup")).toBeUndefined();
  });

  it("a lookup while the call closes delays the hang-up, never cancels it (probe P3)", async () => {
    const { conductor, scheduler, messenger, say } = await toRecap();
    await say("user", "No, that's all.");
    conductor.onVoiceTurn("start");
    conductor.onVoiceTurn("text", "Thanks for calling, goodbye!");
    conductor.onVoiceTurn("end");
    expect(conductor.phase).toBe("goodbye");
    // The backend saves once more as the call closes.
    await say("assistant", "", ["save_intake"]);
    await say("tool", JSON.stringify({ status: "saved", missing: [], wrap_up: false }));
    await scheduler.advance(60_000);
    expect(messenger.all("hangup")).toHaveLength(1);
    expect(messenger.last("hangup")!.at).toBeLessThan(20_000);
    expect(conductor.phase).toBe("ended");
  });

  it("a lookup in closing whose result never comes still ends with the goodbye and the hang-up", async () => {
    const { conductor, scheduler, messenger, say } = await toRecap();
    await say("user", "No, that's all.");
    expect(conductor.phase).toBe("goodbye");
    await say("assistant", "", ["save_intake"]);
    await scheduler.advance(TOOL_RESULT_MAX_MS + HANGUP_AFTER_GOODBYE_MS + 1);
    expect(messenger.all("caller")).toHaveLength(0);
    expect(messenger.last("hangup")).toBeDefined();
  });

  it("a goodbye heard as the voice's turn streams starts the hang-up as well", async () => {
    const { conductor, scheduler, messenger, say } = await toRecap();
    await say("user", "No, that's all.");
    conductor.onVoiceTurn("start");
    conductor.onVoiceTurn("text", "Alright, have a great day. Bye!");
    conductor.onVoiceTurn("end");
    await scheduler.advance(HANGUP_AFTER_HEARD_GOODBYE_MS);
    expect(messenger.last("hangup")).toBeDefined();
  });

  it("the caller speaks again after the goodbye: the hang-up is cancelled and the call goes on", async () => {
    const { conductor, scheduler, messenger, say } = await toRecap();
    await say("user", "No, that's all.");
    await say("assistant", "Thanks for calling, goodbye!");
    await say("user", "Oh wait, one more thing, can you also look at my water heater?");
    expect(conductor.phase).toBe("intake");
    await scheduler.advance(HANGUP_AFTER_HEARD_GOODBYE_MS * 3);
    expect(messenger.last("hangup")).toBeUndefined();
  });

  it("the caller's own \"Hello?\" after the goodbye cancels the hang-up: they are still on the line (review fix)", async () => {
    const { conductor, scheduler, messenger, say } = await toRecap();
    await say("user", "No, that's all.");
    await say("assistant", "Thanks for calling, goodbye!");
    await say("user", FORCE_TURN_LINE);
    expect(conductor.phase).toBe("intake");
    await scheduler.advance(HANGUP_AFTER_HEARD_GOODBYE_MS * 2);
    expect(messenger.last("hangup")).toBeUndefined();
  });

  it("the caller says bye back: the hang-up comes quickly", async () => {
    const { scheduler, messenger, say } = await toRecap();
    await say("user", "No, that's all.");
    await say("assistant", "Thanks for calling, goodbye!");
    await say("user", "Bye.");
    await scheduler.advance(HANGUP_AFTER_CALLER_BYE_MS);
    expect(messenger.last("hangup")).toBeDefined();
  });

  it("gas after \"nothing else\" goes back to safety, never a hang-up", async () => {
    const { conductor, scheduler, messenger, say } = await toRecap();
    await say("user", "No, but now I smell gas in the kitchen.");
    expect(conductor.phase).toBe("intake");
    expect(conductor.tracker.mode).toBe("emergency");
    expect(messenger.last("system")!.content).toContain("call 911");
    await scheduler.advance(voiceDoneMs(6) + HANGUP_AFTER_GOODBYE_MS);
    expect(messenger.last("hangup")).toBeUndefined();
  });

  it("a step skipped before the caller is done comes first, then the goodbye", async () => {
    const { conductor, messenger, say } = conductorFor(shop({ callSteps: { askAddress: false } }));
    await say("assistant", "Can I get your name?");
    await say("user", "Sam.");
    await say("assistant", "Is the number you're calling from the best callback number?");
    await say("user", "Yes.");
    await say("assistant", "Do you have pets?");
    await say("user", "One small dog.");
    await say("assistant", "Got it, one small dog. Anything else?");
    await say("user", "No, that's all.");
    expect(conductor.phase).toBe("intake");
    expect(messenger.last("system")!.content).toContain("OFFICE: before you say goodbye, check the schedule");
    await say("assistant", "", ["check_availability"]);
    await say("tool", JSON.stringify({ status: "pending", slots: [], spokenSummary: null }));
    await say("assistant", "Nothing is open right now. What day and time suits you?");
    await say("user", "Tomorrow morning.");
    await say("assistant", "So Sam, tomorrow morning, the owner will confirm. Anything else?");
    await say("user", "No, that's all.");
    expect(conductor.phase).toBe("goodbye");
  });

  it("once the record shows an emergency, no booking step is ever sent", async () => {
    const { scheduler, messenger, say } = conductorFor(shop(), {
      loadFacts: async () => ({ call: { id: "c1", fields: { ...emptyFields(), callerName: "Sam" }, emergency: { emergency: true, severity: "life_safety" } as never, billingDisposition: "billable" as never }, toolEvents: [], booked: false }),
    });
    await say("assistant", "Do you have pets?");
    // The first note goes at once (the record is read just after it); from then on, the emergency plan.
    const first = messenger.sent.length;
    await say("user", "One dog.");
    await scheduler.advance(30_000);
    const later = messenger.sent.slice(first);
    expect(later.some((item) => /schedule|open times/.test(item.content))).toBe(false);
    expect(later.some((item) => item.content.includes("call 911"))).toBe(true);
  });
});

describe("fix 5: the server captures the data", () => {
  it("saves the problem, name, confirmed number, address and answers itself, checks the area, and passes the result on", async () => {
    const { messenger, recorder, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "Hi. My kitchen faucet has a slow drip.");
    // The caller's words about the problem, without the greeting (walk 12).
    expect(recorder.saves[0]).toEqual({ fields: { problemDescription: "My kitchen faucet has a slow drip." } });
    expect(recorder.triaged.map((item) => item.words)).toEqual(["My kitchen faucet has a slow drip."]);
    await say("assistant", "We can help with that. Can I get your name?");
    await say("user", "Yeah. It's Sam Carter.");
    await say("assistant", "Thanks, Sam. Is the number you're calling from the best callback number?");
    await say("user", "Yes, it is.");
    await say("assistant", "What's the address where you need the service?");
    // The area is the server's: no note asks the voice to check it.
    expect(messenger.sent.some((item) => item.content.includes("have the office check the service area"))).toBe(false);
    await say("user", "One zero zero Main Street, Springfield IL.");
    expect(recorder.areas).toEqual(["100 Main Street, Springfield IL"]);
    expect(messenger.last("system")!.content).toBe(`OFFICE: The office checked: that address is in the service area. Tell the caller that, then ask the caller: "${PETS}".`);
    await say("assistant", "Good news, that's in our area. Do you have pets?");
    await say("user", "One small dog.");
    expect(recorder.saves.slice(1)).toEqual([
      { fields: { callerName: "Sam Carter" } },
      { fields: { callbackNumber: CALLER_ID } },
      { fields: { address: "100 Main Street, Springfield IL" } },
      { fields: {}, extraAnswerSlots: ["One small dog."] },
    ]);
  });

  it("a caller who wants another number is asked for it, and the digits they give are saved", async () => {
    const { conductor, messenger, recorder, say } = conductorFor();
    conductor.tracker.done.add("name");
    await say("assistant", "Is the number you're calling from the best callback number?");
    await say("user", "No, use my cell.");
    expect(messenger.last("system")!.content).toBe(`OFFICE: next, ask the caller: "${CALLBACK_NUMBER_QUESTION}"`);
    await say("assistant", CALLBACK_NUMBER_QUESTION);
    await say("user", "It's nine four one, five five five, zero one one zero.");
    expect(recorder.saves.at(-1)).toEqual({ fields: { callbackNumber: "+19415550110" } });
  });

  it("an address with no city or zip code: the city is asked for, then the area is checked with both", async () => {
    const { messenger, recorder, say } = conductorFor(shop(), { area: "incomplete" });
    await say("assistant", "What's the address where you need the service?");
    await say("user", "42 Elm Street.");
    // Never "ZIP" in capitals: the voice spelled it "Z P Y" on a real call (walk 12).
    expect(messenger.last("system")!.content).toBe('OFFICE: next, ask the caller: "What city is that in?"');
    await say("assistant", "What city is that in?");
    await say("user", "Springfield.");
    expect(recorder.areas).toEqual(["42 Elm Street", "42 Elm Street, Springfield"]);
  });

  it("without a recorder (no server capture) the voice's backend still runs the area check", async () => {
    const { messenger, say } = conductorFor(shop(), { recorder: "none" });
    await say("assistant", "What's the address where you need the service?");
    expect(messenger.last("system")!.content).toBe("OFFICE: next, have the office check the service area for the address the caller gave and tell them the result.");
  });
});

describe("fix 1: one plan, one next question", () => {
  /** A real CallService behind the recorder: what the tools answer is read from the same record. */
  async function world(config: BusinessConfig) {
    const store = new InMemoryStore();
    await store.saveConfig({ ...config, tenantId: "demo" });
    const now = new Date("2026-01-15T15:00:00.000Z");
    // A speech-to-speech shop: its tool answers follow the plan (the standard voice's never do; see below).
    const service = new CallService(store, new InMemoryCalendar(), { now: () => now }, "https://front-office.example", { speechToSpeech: () => true });
    await service.recordStarted({ eventId: "start:plan", tenantId: "demo", providerCallId: "plan", fromNumber: CALLER_ID, startedAt: now.toISOString() });
    const recorder: ConductorRecorder = {
      saveIntake: async ({ fields, extraAnswerSlots }) => { await service.saveIntake({ tenantId: "demo", providerCallId: "plan", fromNumber: CALLER_ID, fields, ...(extraAnswerSlots ? { extraAnswerSlots } : {}) }); },
      triage: async (words) => service.triageCall({ tenantId: "demo", providerCallId: "plan", fromNumber: CALLER_ID, problemDescription: words }),
      checkServiceArea: (address) => service.checkServiceArea({ tenantId: "demo", providerCallId: "plan", address }),
      callerId: async () => CALLER_ID,
    };
    const scheduler = new ManualScheduler();
    const messenger = new RecordingMessenger(scheduler);
    const logs: Array<Record<string, unknown>> = [];
    const loadFacts = async (): Promise<ConductorFacts> => {
      const call = (await store.getCallByProviderId("plan"))!;
      return { call, toolEvents: await store.listToolEvents(call.id), booked: Boolean(await store.getBookingForCall(call.id)) };
    };
    const demoConfig: BusinessConfig = { ...config, tenantId: "demo" };
    const conductor = new CallConductor({ callControlId: "plan", tenantId: "demo", config: demoConfig, messenger, scheduler, recorder, loadFacts, log: (entry) => logs.push(entry) });
    const say = async (role: string, text: string) => { conductor.onItem({ role, text }); await settle(); if (role === "assistant") await scheduler.advance(STEER_HOLD_MS); };
    /** The plan step the tools would name now, from the record. */
    const toolStep = async () => {
      const call = (await store.getCallByProviderId("plan"))!;
      const saved = await store.getConfig("demo");
      return nextStepFromFacts(saved, call.fields.askedQuestions ?? [], { fields: call.fields, toolEvents: await store.listToolEvents(call.id), emergency: call.emergency?.emergency === true });
    };
    const lastSteer = () => [...logs].reverse().find((entry) => entry.event === "conductor_steer")?.step;
    return { service, store, conductor, messenger, say, toolStep, lastSteer };
  }

  const scripts: Record<string, { config: BusinessConfig; turns: Array<[string, string]> }> = {
    default: {
      config: shop(),
      turns: [
        ["Thanks for calling. How can I help?", "My kitchen faucet has a slow drip."],
        ["We can help. Can I get your name?", "Sam Carter."],
        [`Thanks, Sam. ${CALLBACK_QUESTION}`, "Yes, it is."],
        ["What's the address where you need the service?", "100 Main Street, Springfield IL."],
        [`Good news, that's in our area. ${PETS}`, "One small dog."],
      ],
    },
    addroff: {
      config: shop({ callSteps: { askAddress: false } }),
      turns: [
        ["Thanks for calling. How can I help?", "My kitchen faucet has a slow drip."],
        ["Can I get your name?", "Sam Carter."],
        [CALLBACK_QUESTION, "Yes, that's the best number."],
        [PETS, "One small dog."],
      ],
    },
    timesoff: {
      config: shop({ callSteps: { offerTimes: false } }),
      turns: [
        ["Thanks for calling. How can I help?", "My kitchen faucet has a slow drip."],
        ["Can I get your name?", "Sam Carter."],
        [CALLBACK_QUESTION, "Yes."],
        ["What's the address where you need the service?", "One zero zero Main Street, Springfield IL."],
        [PETS, "One small dog."],
      ],
    },
  };

  for (const [name, script] of Object.entries(scripts)) {
    it(`${name}: after every answer, the tools' next step is the conductor's note, and the callback comes right after the name`, async () => {
      const { service, conductor, messenger, say, toolStep, lastSteer } = await world(script.config);
      const plan = buildCallPlan(script.config).map((step) => step.id);
      const named: string[] = [];
      for (const [voice, caller] of script.turns) {
        await say("assistant", voice);
        await say("user", caller);
        const tool = await toolStep();
        expect(lastSteer(), `${name} after "${caller}"`).toBe(tool?.id ?? "goodbye");
        named.push(tool?.id ?? "goodbye");
        // The words match too: the note quotes the same question the tool answer gives.
        const toolQuestion = quoted(await service.nextQuestionForCall("plan"));
        if (toolQuestion) expect(quoted(messenger.last("system")!.content), name).toBe(toolQuestion);
      }
      // The plan's order (the area check folds into the address answer), the callback right after the name.
      expect(named).toEqual(plan.filter((id) => id !== "area").slice(0, named.length));
      expect(named[1]).toBe("callback");
      expect(conductor.tracker.done.has("callback")).toBe(true);
    });
  }

  it("triage_call, save_intake and the area check name the callback right after the name, never the caller ID as done", async () => {
    const { service } = await world(shop());
    const triage = await service.triageCall({ tenantId: "demo", providerCallId: "plan", fromNumber: CALLER_ID, problemDescription: "Kitchen faucet drips.", callerName: "Sam Carter" });
    expect(triage.next_question).toBe(`Ask the caller next, in these words: "${CALLBACK_QUESTION}"`);
    const saved = await service.saveIntake({ tenantId: "demo", providerCallId: "plan", fromNumber: CALLER_ID, fields: { problemDescription: "Kitchen faucet drips.", callerName: "Sam Carter" } });
    expect(saved.missing).toContain("callback_number");
    expect(saved.next_question).toBe(`Ask the caller next, in these words: "${CALLBACK_QUESTION}"`);
    const confirmed = await service.saveIntake({ tenantId: "demo", providerCallId: "plan", fromNumber: CALLER_ID, fields: { problemDescription: "", callbackNumber: CALLER_ID } });
    expect(confirmed.next_question).toBe(`Ask the caller next, in these words: "What's the address where you need the service?"`);
    const area = await service.checkServiceArea({ tenantId: "demo", providerCallId: "plan", address: "100 Main Street, Springfield IL" });
    expect(area.message).toContain(`ask the caller in these words: "${PETS}"`);
    expect(area.next_question).toBe(`Ask the caller next, in these words: "${PETS}"`);
  });

  it("the standard voice's tool answers stay as they were: the caller ID is the number, an emergency names no question", async () => {
    const store = new InMemoryStore();
    await store.saveConfig({ ...shop(), tenantId: "demo" });
    const now = new Date("2026-01-15T15:00:00.000Z");
    const service = new CallService(store, new InMemoryCalendar(), { now: () => now }, "https://front-office.example");
    await service.recordStarted({ eventId: "start:std", tenantId: "demo", providerCallId: "std", fromNumber: CALLER_ID, startedAt: now.toISOString() });
    const triage = await service.triageCall({ tenantId: "demo", providerCallId: "std", fromNumber: CALLER_ID, problemDescription: "Kitchen faucet drips." });
    expect(triage.next_question).toBe(`Ask the caller next, in these words: "${NAME_QUESTION}"`);
    const saved = await service.saveIntake({ tenantId: "demo", providerCallId: "std", fromNumber: CALLER_ID, fields: { problemDescription: "Kitchen faucet drips.", callerName: "Sam Carter" } });
    expect(saved.missing).not.toContain("callback_number");
    expect(saved.next_question).toBe(`Ask the caller next, in these words: "What's the address where you need the service?"`);
    const area = await service.checkServiceArea({ tenantId: "demo", providerCallId: "std", address: "100 Main Street, Springfield IL" });
    expect(area).not.toHaveProperty("next_question");
    expect(area.message).toContain(`Next, ask the caller in these words: "${PETS}" Ask the shop's questions before any time.`);
    expect(await service.nextQuestionForCall("std")).toBeUndefined();
    // An emergency: the alert goes, and no question rides on the answer (its SAFETY rules lead).
    await service.recordStarted({ eventId: "start:std-gas", tenantId: "demo", providerCallId: "std-gas", fromNumber: CALLER_ID, startedAt: now.toISOString() });
    const gas = await service.triageCall({ tenantId: "demo", providerCallId: "std-gas", fromNumber: CALLER_ID, problemDescription: "I smell gas in the kitchen." });
    expect(gas.emergency).toBe(true);
    expect(gas).not.toHaveProperty("next_question");
    const gasSave = await service.saveIntake({ tenantId: "demo", providerCallId: "std-gas", fromNumber: CALLER_ID, fields: { problemDescription: "I smell gas in the kitchen.", callerName: "Sam Carter" } });
    expect(gasSave).not.toHaveProperty("next_question");
    // A request for a person keeps the caller ID as the callback number, as on main.
    await service.queueHumanHandoff({ tenantId: "demo", providerCallId: "std", fromNumber: CALLER_ID });
    expect((await store.getCallByProviderId("std"))?.fields.callbackNumber).toBe(CALLER_ID);
  });
});

describe("conversation event stream", () => {
  it("reads Telnyx items: caller text, the voice's text parts, a backend tool call", () => {
    expect(conversationItem({ role: "user", content: "Sam Carter." })).toEqual({ role: "user", text: "Sam Carter." });
    expect(conversationItem({ id: "a1", role: "assistant", content: [{ type: "text", text: "Can I get your name?" }] })).toEqual({ id: "a1", role: "assistant", text: "Can I get your name?" });
    expect(conversationItem({ role: "assistant", content: [], tool_calls: [{ function: { name: "save_intake" } }] })?.toolCalls).toEqual(["save_intake"]);
    expect(conversationItem({ role: "assistant", content: [{ type: "text", text: "" }] })?.toolCalls).toEqual(["unknown"]);
  });

  it("starts a conductor for a shop's conversation, replays what arrived before the shop was found, and follows the voice's turns", async () => {
    const handlers = new Map<string, (data?: unknown) => void>();
    const ws = { on: (event: string, fn: (data?: unknown) => void) => { handlers.set(event, fn); return ws; }, close: () => undefined } as never;
    const scheduler = new ManualScheduler();
    const messenger = new RecordingMessenger(scheduler);
    const logs: Array<Record<string, unknown>> = [];
    const recorded: string[] = [];
    handleConversation(ws, {
      secret: "x".repeat(32), messenger, scheduler, log: (entry) => logs.push(entry),
      resolve: async ({ assistantId }) => assistantId === "assistant-shop" ? { tenantId: "shop_conductor", config: shop(), questions: [PETS] } : null,
      loadFacts: async () => ({ call: null, toolEvents: [], booked: false }),
      recorder: ({ callControlId }) => ({ saveIntake: async () => { recorded.push(`save:${callControlId}`); }, triage: async () => null, checkServiceArea: async () => null, callerId: async () => CALLER_ID }),
    });
    const send = (event: unknown) => handlers.get("message")!(Buffer.from(JSON.stringify(event)));
    send({ type: "session.created", session: { assistant_id: "assistant-shop", call_control_id: "v3:lab" } });
    send({ type: "conversation.item.created", item: { role: "assistant", content: [{ type: "text", text: "Can I get your name?" }] } });
    await settle();
    await scheduler.advance(STEER_HOLD_MS);
    expect(logs.find((entry) => entry.event === "conductor_started")).toMatchObject({ steps: "name,callback,address,area,question_1,times,recap" });
    expect(messenger.last("system")!.content).toContain("best callback number");
    send({ type: "conversation.item.created", item: { role: "user", content: "Sam Carter." } });
    await settle();
    expect(recorded).toEqual(["save:v3:lab"]);
    // The voice speaking: nothing goes over it.
    send({ type: "response.created", response: { id: "r1" } });
    await scheduler.advance(VOICE_TURN_MAX_MS - 1);
    expect(messenger.last("caller")).toBeUndefined();
    send({ type: "response.text.delta", delta: "Thanks, Sam. " });
    send({ type: "response.done", response: { id: "r1" } });
    send({ type: "session.ended", reason: "hangup" });
    await scheduler.advance(60_000);
    expect(messenger.last("caller")).toBeUndefined();
  });

  it("is set on speech-to-speech assistants only, at a secret wss URL, and switched off on rollback", () => {
    const secret = "t".repeat(32);
    expect(conversationEventsUrl("https://callotto.example/", secret)).toBe(`wss://callotto.example/telnyx/conversation-events?token=${conversationEventsToken(secret)}`);
    expect(conversationEventsUrl("http://127.0.0.1:8787", secret)).toBeNull();
    const env = { TELNYX_S2S_TENANT_IDS: [], TELNYX_S2S_MODEL: "nvidia/NVIDIA-NemotronLabs-VoiceChat-11B", TELNYX_S2S_VOICE: "NemotronVoiceChat.Aria", TELNYX_S2S_BACKEND_MODEL: "zai-org/GLM-5.3-Flash", TELNYX_VOICE_MODE: "speech_to_speech" as const, PUBLIC_BASE_URL: "https://callotto.example", TOOL_TOKEN: secret };
    const s2s = buildShopAssistantPayload(shop(), "https://callotto.example", { speechToSpeech: speechToSpeechSettings(env) });
    expect(s2s.mode).toBe("speech_to_speech");
    expect(s2s.payload.websocket_settings).toEqual({ enabled: true, url: conversationEventsUrl("https://callotto.example", secret) });
    const standard = buildShopAssistantPayload(shop(), "https://callotto.example", { speechToSpeech: speechToSpeechSettings({ ...env, TELNYX_VOICE_MODE: "standard" }) });
    expect(standard.payload.websocket_settings).toBeUndefined();
    expect(rollbackFields({ delegation_settings: { enabled: true, model: "zai-org/GLM-5.3-Flash" }, websocket_settings: { enabled: true } })).toEqual({ model: "zai-org/GLM-5.3-Flash", delegation_settings: { enabled: false }, websocket_settings: { enabled: false } });
    expect(rollbackFields({ delegation_settings: { enabled: true, model: "zai-org/GLM-5.3-Flash" }, post_conversation_settings: { enabled: true } })).toEqual({ model: "zai-org/GLM-5.3-Flash", delegation_settings: { enabled: false }, post_conversation_settings: { enabled: false } });
  });
});

describe("tools and transcript", () => {
  it("leaves the server's lines out of the transcript and the caller's words", () => {
    const rawBody = JSON.stringify({ data: { record_type: "event", event_type: "call.conversation.ended", id: "e1", occurred_at: "2026-11-30T17:02:00.000Z", payload: {
      assistant_id: "assistant-shop", call_control_id: "v3:lab", from: "+15555550100", duration_sec: 60,
      messages: [
        { role: "assistant", content: "How can I help?" },
        { role: "user", content: FORCE_TURN_LINE },
        { role: "user", content: "My faucet drips." },
        { role: "assistant", content: "Can I get your name?" },
        { role: "user", content: `${SERVER_NOTE_PREFIX}, not the caller: the caller is waiting.]` },
        { role: "user", content: "Sam Carter." },
        { role: "user", content: CALLER_GOODBYE_CUE },
      ],
    } } });
    const summary = toTelnyxCallSummary(asTelnyxConversationEnded(parseTelnyxEnvelope(rawBody)), rawBody, "demo", new Date("2026-11-30T17:02:01.000Z"), null);
    expect(summary.transcript).toBe("Otto: How can I help?\nCaller: My faucet drips.\nOtto: Can I get your name?\nCaller: Sam Carter.");
    // The caller's words about the problem only, from before the first question (never every caller line: walk 12).
    expect(summary.fields.problemDescription).toBe("My faucet drips.");
    expect(summary.problemFromTranscript).toBe(true);
  });

  it("a later save with only an answer keeps it", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(shop({ tenantId: "demo" }));
    const now = new Date("2026-01-15T15:00:00.000Z");
    const service = new CallService(store, new InMemoryCalendar(), { now: () => now }, "https://front-office.example");
    await service.recordStarted({ eventId: "start:q", tenantId: "demo", providerCallId: "q", fromNumber: CALLER_ID, startedAt: now.toISOString() });
    await service.saveIntake({ tenantId: "demo", providerCallId: "q", fromNumber: CALLER_ID, fields: { problemDescription: "Kitchen faucet drips.", callerName: "Sam Carter" } });
    const later = await service.saveIntake({ tenantId: "demo", providerCallId: "q", fromNumber: CALLER_ID, fields: { problemDescription: "" }, extraAnswerSlots: ["One small dog."] });
    expect(later.status).toBe("saved");
    const call = await store.getCallByProviderId("q");
    expect(call?.fields.problemDescription).toBe("Kitchen faucet drips.");
    expect(call?.fields.extraAnswers).toEqual([{ question: PETS, answer: "One small dog." }]);
  });
});

describe("a step the voice skipped", () => {
  it("comes back before the recap instead of pulling the call backwards", () => {
    const tracker = new CallPlanTracker(shop());
    tracker.onAssistant("Can I get your name?");
    tracker.onCaller("Sam Carter.");
    tracker.onAssistant("Thanks, Sam. What's the address where you need the service?");
    tracker.onCaller("100 Main Street.");
    tracker.onToolResult("check_service_area", { status: "covered" });
    expect(tracker.next()?.id).toBe("question_1");
    tracker.onAssistant("Good news, you're covered. Do you have pets?");
    expect(tracker.after("question_1")?.id).toBe("times");
    tracker.onCaller("One small dog.");
    tracker.onToolResult("check_availability", { status: "pending", slots: [] });
    expect(tracker.after("times")?.id).toBe("callback");
    tracker.onCaller("Tomorrow morning works.");
    tracker.onAssistant("Is the number you're calling from the best callback number?");
    tracker.onCaller("Yes.");
    expect(tracker.next()?.id).toBe("recap");
  });
});

function emptyFields() {
  return { callerName: null, companyName: null, callbackNumber: null, address: null, serviceCategory: null, serviceCategoryConfidence: 0, problemDescription: "", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0 };
}

describe("review round 4: the emergency path, a message for the owner, realistic answers", () => {
  it("danger reported in answer to the address leaves the address open: after the safety line, \"where are you\" (probe P1)", async () => {
    const { conductor, messenger, recorder, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "My kitchen faucet drips.");
    await say("assistant", "Can I get your name?");
    await say("user", "Sam Carter.");
    await say("assistant", "Is the number you're calling from the best callback number?");
    await say("user", "Yes.");
    await say("assistant", "What's the address where you need the service?");
    await say("user", "Wait, I smell gas now, it's really strong.");
    expect(conductor.tracker.mode).toBe("emergency");
    expect(conductor.tracker.done.has("address")).toBe(false);
    expect(recorder.saves.some((save) => save.fields.address)).toBe(false);
    expect(messenger.last("system")!.content).toContain("call 911 or the gas utility");
    await say("assistant", "Please leave the house now and call 911 or the gas utility from outside. The owner has been alerted.");
    expect(messenger.last("system")!.content).toBe(`OFFICE: next, ask the caller: "${EMERGENCY_ADDRESS_QUESTION}"`);
    expect(messenger.sent.some((item) => item.content.includes("nothing else"))).toBe(false);
    await say("user", "Okay, I'm going outside now.");
    expect(messenger.all("hangup")).toHaveLength(0);
    await say("assistant", EMERGENCY_ADDRESS_QUESTION);
    await say("user", "100 Main Street, Springfield.");
    expect(recorder.saves.at(-1)).toEqual({ fields: { address: "100 Main Street, Springfield" } });
    // Everything taken: the owner calls back (never "the caller has nothing else"), then the goodbye and the hang-up.
    expect(conductor.phase).toBe("goodbye");
    expect(messenger.last("system")!.content).toBe(EMERGENCY_DONE_NOTE);
  });

  it("danger reported in answer to the name leaves the name to ask after the safety line (probe P1)", async () => {
    const { conductor, messenger, recorder, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "My faucet drips.");
    await say("assistant", "Can I get your name?");
    await say("user", "Hold on, there's smoke coming out of the furnace!");
    expect(conductor.tracker.mode).toBe("emergency");
    expect(conductor.tracker.done.has("name")).toBe(false);
    expect(recorder.saves.some((save) => save.fields.callerName)).toBe(false);
    await say("assistant", "Leave the building now and call 911 from outside. The owner has been alerted.");
    expect(messenger.last("system")!.content).toBe(`OFFICE: next, ask the caller: "${NAME_QUESTION}"`);
  });

  it("a caller who asks for a person at the start leaves a message: name, number, what it's about, then \"Anything else?\" (probe P5)", async () => {
    const { conductor, scheduler, messenger, recorder, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "Can I talk to the owner?");
    expect(conductor.tracker.mode).toBe("human");
    // The request alone is no problem to save.
    expect(recorder.saves).toEqual([]);
    await say("assistant", "The owner can't come to the phone, but I can take a message. Can I get your name?");
    await say("user", "Sam Carter.");
    await say("assistant", "Is the number you're calling from the best callback number?");
    expect(messenger.last("system")!.content).toBe(`OFFICE: next, ask the caller: "${MESSAGE_QUESTION}"`);
    await say("user", "Yes.");
    await say("assistant", MESSAGE_QUESTION);
    await say("user", "My water heater is leaking in the garage.");
    expect(recorder.saves).toContainEqual({ fields: { problemDescription: "My water heater is leaking in the garage." } });
    expect(recorder.triaged.map((item) => item.words)).toContain("My water heater is leaking in the garage.");
    expect(messenger.last("system")!.content).toBe('OFFICE: next, say what happens next and why (the owner gets their message now and will call them back), then ask: "Anything else?".');
    // Never "the caller has nothing else" before they said so, and no hang-up while the caller is still answering.
    expect(messenger.sent.some((item) => item.content.includes("nothing else"))).toBe(false);
    await say("assistant", "Got it. The owner will call you back. Anything else?");
    await say("user", "No, that's all, thanks.");
    expect(conductor.phase).toBe("goodbye");
    await scheduler.advance(voiceDoneMs(6) + HANGUP_AFTER_GOODBYE_MS);
    expect(messenger.last("hangup")).toBeDefined();
  });

  it("a caller who asks for a person and says the problem in the same breath has the problem kept (probe P5)", async () => {
    const { conductor, recorder, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "Hi, can I talk to the owner? My water heater is leaking.");
    expect(conductor.tracker.mode).toBe("human");
    expect(recorder.saves[0]).toEqual({ fields: { problemDescription: "My water heater is leaking." } });
    expect(conductor.tracker.done.has("problem")).toBe(true);
    expect(conductor.tracker.next()?.id).toBe("name");
  });

  it("realistic answers: a wait, a non-name and an unsure address are never saved; the real answers are (probes P7, P11)", async () => {
    const { conductor, messenger, recorder, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "My kitchen faucet drips.");
    await say("assistant", "Can I get your name?");
    // "Hold on": still answering, nothing taken.
    await say("user", "Yeah, hold on.");
    expect(conductor.tracker.done.has("name")).toBe(false);
    await say("user", "It's for my mom's house.");
    // Not a name: asked again, nothing saved.
    expect(recorder.saves.some((save) => save.fields.callerName)).toBe(false);
    expect(messenger.last("system")!.content).toBe(`OFFICE: next, ask the caller: "${NAME_QUESTION}"`);
    await say("assistant", "Sure. Can I get your name?");
    await say("user", "Sam Carter.");
    expect(recorder.saves.at(-1)).toEqual({ fields: { callerName: "Sam Carter" } });
    await say("assistant", "Thanks, Sam. Is the number you're calling from the best callback number?");
    await say("user", "No, that's the best number.");
    expect(recorder.saves.at(-1)).toEqual({ fields: { callbackNumber: CALLER_ID } });
    await say("assistant", "What's the address where you need the service?");
    await say("user", "Hmm let me think, I'm not sure of the exact number.");
    expect(recorder.saves.some((save) => save.fields.address)).toBe(false);
    expect(recorder.areas).toEqual([]);
    expect(messenger.last("system")!.content).toBe(`OFFICE: next, ask the caller: "What's the address where you need the service?"`);
    await say("assistant", "No problem. What's the address where you need the service?");
    await say("user", "Actually it's 200 Main Street in Lakeview Springs.");
    expect(recorder.saves.at(-1)).toEqual({ fields: { address: "200 Main Street in Lakeview Springs" } });
    expect(recorder.areas).toEqual(["200 Main Street in Lakeview Springs"]);
  });

  it("an early \"Actually I gotta go, bye.\" is a goodbye, never the address: no forced turns, the server hangs up (probe P11)", async () => {
    const { conductor, scheduler, messenger, recorder, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "My kitchen faucet drips.");
    await say("assistant", "What's the address where you need the service?");
    await say("user", "Actually I gotta go, bye.");
    expect(recorder.saves.some((save) => save.fields.address)).toBe(false);
    expect(conductor.phase).toBe("goodbye");
    expect(messenger.last("system")!.content).toBe(`OFFICE: the caller has to go. Say: "${GOODBYE_LINE}"`);
    await scheduler.advance(HANGUP_AFTER_GOODBYE_MS);
    expect(messenger.all("caller")).toHaveLength(0);
    expect(messenger.all("hangup")).toHaveLength(1);
    expect(messenger.last("hangup")!.at).toBeLessThanOrEqual(HANGUP_AFTER_GOODBYE_MS + STEER_HOLD_MS * 4);
  });

  it("a caller who has to go before the safety line still hears it first", async () => {
    const { messenger, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "I smell gas in the kitchen.");
    await say("user", "I have to go, bye.");
    expect(messenger.last("system")!.content).toContain("tell them to leave the building now and call 911 or the gas utility from outside");
  });

  it("an urgent call that turns life-safety reaches the owner as a second, more pressing alert (probe P10, owner texts from #118)", async () => {
    const store = new InMemoryStore();
    await store.saveConfig({ ...shop({ emergencyKeywords: ["no heat"] }), tenantId: "demo" });
    const now = new Date("2026-01-15T15:00:00.000Z");
    const service = new CallService(store, new InMemoryCalendar(), { now: () => now }, "https://front-office.example", { speechToSpeech: () => true });
    await service.recordStarted({ eventId: "start:esc", tenantId: "demo", providerCallId: "esc", fromNumber: CALLER_ID, startedAt: now.toISOString() });
    const recorder: ConductorRecorder = {
      saveIntake: async ({ fields }) => { await service.saveIntake({ tenantId: "demo", providerCallId: "esc", fromNumber: CALLER_ID, fields }); },
      triage: async (words) => service.triageCall({ tenantId: "demo", providerCallId: "esc", fromNumber: CALLER_ID, problemDescription: words }),
      checkServiceArea: (address) => service.checkServiceArea({ tenantId: "demo", providerCallId: "esc", address }),
      callerId: async () => CALLER_ID,
    };
    const scheduler = new ManualScheduler();
    const messenger = new RecordingMessenger(scheduler);
    const conductor = new CallConductor({ callControlId: "esc", tenantId: "demo", config: await store.getConfig("demo"), messenger, scheduler, recorder });
    conductor.onItem({ role: "assistant", text: "Thanks for calling. How can I help?" });
    await scheduler.advance(STEER_HOLD_MS);
    conductor.onItem({ role: "user", text: "We have no heat in the house." });
    await settle();
    const call = (await store.getCallByProviderId("esc"))!;
    const texts = async () => (await store.listNotifications(call.id)).filter((item) => item.channel === "sms");
    expect((await texts()).map((item) => item.idempotencyKey)).toEqual([`human-handoff:${call.id}:urgent:sms:owner-primary`]);
    conductor.onItem({ role: "user", text: "And now I smell gas too." });
    await settle();
    const after = await texts();
    expect(after.map((item) => item.idempotencyKey)).toEqual([`human-handoff:${call.id}:urgent:sms:owner-primary`, `human-handoff:${call.id}:emergency:sms:owner-primary`]);
    expect((await store.getCallByProviderId("esc"))!.emergency?.severity).toBe("life_safety");
    // The same danger said again sends nothing more.
    conductor.onItem({ role: "user", text: "The gas smell is really strong." });
    await settle();
    expect(await texts()).toHaveLength(2);
  });
});

describe("review round 4: an emergency's last answer", () => {
  it("an answer to \"where are you\" that holds no address is asked again, never closed on", async () => {
    const { conductor, messenger, recorder, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "I smell gas in the kitchen.");
    await say("assistant", "Please leave the house now and call 911 or the gas utility from outside. Can I get your name?");
    await say("user", "Sam Carter.");
    await say("assistant", "Is the number you're calling from the best callback number?");
    await say("user", "Yes.");
    await say("assistant", EMERGENCY_ADDRESS_QUESTION);
    await say("user", "I'm not sure, it's my mom's place.");
    expect(conductor.phase).toBe("intake");
    expect(recorder.saves.some((save) => save.fields.address)).toBe(false);
    expect(messenger.last("system")!.content).toBe(`OFFICE: next, ask the caller: "${EMERGENCY_ADDRESS_QUESTION}"`);
    await say("assistant", `Okay. ${EMERGENCY_ADDRESS_QUESTION}`);
    await say("user", "It's 12 Oak Lane, Springfield.");
    expect(recorder.saves.at(-1)).toEqual({ fields: { address: "12 Oak Lane, Springfield" } });
    expect(conductor.phase).toBe("goodbye");
    expect(messenger.last("system")!.content).toBe(EMERGENCY_DONE_NOTE);
  });
});

describe("review round 4: the caller talking while the call closes", () => {
  it("the voice's words reaching the stream after its goodbye (the caller has started to talk) hold the hang-up for the caller's words", async () => {
    const { conductor, scheduler, messenger, say } = await (async () => {
      const harness = conductorFor(shop({ customQuestions: [], callSteps: { askAddress: false, offerTimes: false } }));
      for (const id of ["name", "callback"] as const) harness.conductor.tracker.done.add(id);
      await harness.say("assistant", "So Sam, the owner will call you back. Anything else?");
      return harness;
    })();
    await say("user", "No, that's all.");
    conductor.onVoiceTurn("start");
    conductor.onVoiceTurn("text", "Thanks for calling, goodbye!");
    conductor.onVoiceTurn("end");
    await scheduler.advance(3_000);
    // A later item of the voice's arrives: the caller has started to talk.
    await say("assistant", "Sure, take your time.");
    await scheduler.advance(HANGUP_AFTER_HEARD_GOODBYE_MS);
    expect(messenger.last("hangup")).toBeUndefined();
    await say("user", "Actually, can the owner also look at my garbage disposal?");
    expect(conductor.phase).toBe("intake");
  });

  it("no goodbye cue goes over a caller who started to talk before the voice said goodbye", async () => {
    const harness = conductorFor(shop({ customQuestions: [], callSteps: { askAddress: false, offerTimes: false } }));
    for (const id of ["name", "callback"] as const) harness.conductor.tracker.done.add(id);
    await harness.say("assistant", "So Sam, the owner will call you back. Anything else?");
    await harness.say("user", "No, that's all.");
    expect(harness.conductor.phase).toBe("goodbye");
    await harness.scheduler.advance(voiceDoneMs(6) - 2_000);
    await harness.say("assistant", "Okay, sounds good.");
    await harness.scheduler.advance(3_000);
    expect(harness.messenger.all("caller")).toHaveLength(0);
    await harness.say("user", "Oh, and what are your hours?");
    expect(harness.conductor.phase).toBe("intake");
  });
});

describe("walk 12: a loose smell, the voice's own safety line, an address outside the area", () => {
  it("a caller unsure whether a smell is gas or smoke is an emergency at once: their words about it raise the alert, then the voice says so", async () => {
    const { conductor, messenger, recorder, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "Yeah. Hi. I'm having a problem. I I need your help quickly if you can.");
    // Fillers and a bare ask for help are no problem to save.
    expect(recorder.saves).toEqual([]);
    await say("assistant", "Sure, what's going on?");
    await say("user", "There's this odd smell in the hallway. Can't tell if it's, like, gas or smoke or whatever.");
    expect(conductor.tracker.mode).toBe("emergency");
    expect(conductor.tracker.lifeSafety).toBe(true);
    expect(recorder.triaged.map((item) => item.words)).toEqual(["There's this odd smell in the hallway. Can't tell if it's gas or smoke."]);
    // "The owner has been alerted" comes from the server's note, once the alert went: never from the voice's own prompt.
    expect(messenger.last("system")!.content).toBe("OFFICE: in your very next words, tell the caller to leave the building now and call 911 or the gas utility from outside, and say the owner has been alerted.");
  });

  it("the caller's opening words are the problem, all of them, without the fillers: never one stray line, never the whole call", async () => {
    const { recorder, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "Hi, um, yeah, I need some help.");
    await say("assistant", "Of course. What's happening?");
    await say("user", "My water heater is leaking all over the garage.");
    await say("assistant", "Sorry to hear that. Can I get your name?");
    await say("user", "Sam Carter.");
    expect(recorder.saves.filter((save) => save.fields.problemDescription).map((save) => save.fields.problemDescription)).toEqual(["My water heater is leaking all over the garage."]);
  });

  it("the voice's own safety line makes the call life-safety and alerts the owner once, when no caller words did", async () => {
    const { conductor, messenger, recorder, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "Something in the basement is hissing and my eyes are stinging.");
    expect(conductor.tracker.mode).toBe("normal");
    await say("assistant", "That sounds unsafe. Please leave the house now and call nine one one from outside. Can I get your name?");
    expect(conductor.tracker.mode).toBe("emergency");
    expect(conductor.tracker.lifeSafety).toBe(true);
    expect(conductor.tracker.done.has("safety")).toBe(true);
    expect(recorder.raised).toEqual(["Something in the basement is hissing and my eyes are stinging."]);
    await say("user", "Sam Carter.");
    expect(messenger.last("system")!.content).toBe(`OFFICE: next, ask the caller: "${CALLBACK_QUESTION}"`);
    // Said again: no second alert.
    await say("assistant", "Again, please leave the house and call 911. Is this the best number?");
    expect(recorder.raised).toHaveLength(1);
  });

  it("an alert for the voice's safety line that failed is tried again on the caller's next words, until it goes", async () => {
    const { conductor, recorder, say } = conductorFor();
    let failures = 1;
    const raised: Array<string | null> = [];
    recorder.raiseSafetyAlert = async (problem: string | null) => { raised.push(problem); if (failures-- > 0) throw new Error("store down"); return true; };
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "Something in the basement is hissing and my eyes are stinging.");
    await say("assistant", "Please leave the house now and call 911 from outside. Can I get your name?");
    expect(raised).toHaveLength(1);
    await say("user", "Sam Carter.");
    expect(raised).toHaveLength(2);
    await say("assistant", "Thanks, Sam. Is this the best number?");
    await say("user", "Yes.");
    expect(raised).toHaveLength(2);
    expect(conductor.tracker.lifeSafety).toBe(true);
  });

  it("a voice that says no one needs to call 911 raises nothing", async () => {
    const { conductor, recorder, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", "The furnace filter light is blinking.");
    await say("assistant", "No need to call 911 for that, it's just a reminder. Can I get your name?");
    conductor.onVoiceTurn("start");
    conductor.onVoiceTurn("text", "You don't need to leave the house for a filter light.");
    conductor.onVoiceTurn("end");
    expect(conductor.tracker.mode).toBe("normal");
    expect(recorder.raised).toEqual([]);
  });

  for (const status of ["outside", "unconfigured"] as const) {
    it(`an address ${status === "outside" ? "outside the area" : "with no area set"}: the owner confirms the area and calls back, and no times are ever offered`, async () => {
      const { conductor, messenger, say } = conductorFor(shop(), { area: status });
      conductor.tracker.done.add("name");
      conductor.tracker.done.add("callback");
      await say("assistant", "What's the address where you need the service?");
      await say("user", "100 Main Street, Shelbyville.");
      const heard = status === "outside"
        ? "The office checked: that address may be outside the service area, so the owner will confirm coverage and call them back."
        : "The owner will confirm the address is in the service area and call them back.";
      expect(messenger.last("system")!.content).toBe(`OFFICE: ${heard} Tell the caller that, then ask the caller: "${PETS}".`);
      // The backend looked up times anyway: that is no step the caller must answer.
      conductor.onItem({ role: "tool", text: JSON.stringify({ slots: [{ start: "2026-01-16T15:00:00Z" }], spokenSummary: "Friday at 10 AM", status: "available" }) });
      expect(conductor.tracker.asked).toBeNull();
      await say("assistant", `The owner will confirm that. ${PETS}`);
      await say("user", "One small dog.");
      expect(conductor.tracker.next()?.id).toBe("recap");
      expect(messenger.last("system")!.content).toBe('OFFICE: next, give a one-sentence recap of what you took down and what happens next (when the owner will call and why), then ask: "Anything else?".');
      expect(messenger.sent.some((item) => /open times|schedule/.test(item.content))).toBe(false);
    });
  }

  it("the tools' next question skips the times too, from the record's area check", () => {
    const facts = (status: string) => ({ fields: { callerName: "Sam", callbackNumber: CALLER_ID, address: "100 Main Street", extraAnswers: [{ question: PETS, answer: "No" }] }, toolEvents: [{ tool: "coverage.check", result: "success" as const, metadata: { status } }] });
    expect(nextStepFromFacts(shop(), [PETS], facts("covered"))?.id).toBe("times");
    expect(nextStepFromFacts(shop(), [PETS], facts("outside"))?.id).toBe("recap");
    expect(nextStepFromFacts(shop(), [PETS], facts("unconfigured"))?.id).toBe("recap");
  });

  it("no city after asking twice: the owner confirms the area, no times, and the city question never says ZIP", async () => {
    const { conductor, messenger, recorder, say } = conductorFor(shop(), { area: "incomplete" });
    conductor.tracker.done.add("name");
    conductor.tracker.done.add("callback");
    await say("assistant", "What's the address where you need the service?");
    await say("user", "42 Elm Street.");
    expect(messenger.last("system")!.content).toBe('OFFICE: next, ask the caller: "What city is that in?"');
    await say("assistant", "What city is that in?");
    await say("user", "I'm not sure, hold on.");
    await say("assistant", "No problem. What city is that in?");
    await say("user", "Uh, I don't know.");
    expect(recorder.areas).toEqual(["42 Elm Street"]);
    expect(messenger.last("system")!.content).toBe(`OFFICE: The owner will confirm the address is in the service area and call them back. Tell the caller that, then ask the caller: "${PETS}".`);
    await say("assistant", PETS);
    await say("user", "No pets.");
    expect(conductor.tracker.next()?.id).toBe("recap");
    expect(messenger.sent.some((item) => /\bZIP\b|open times|schedule/.test(item.content))).toBe(false);
  });
});
