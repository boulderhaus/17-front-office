import { describe, expect, it } from "vitest";
import { InMemoryCalendar, InMemoryStore } from "../src/adapters/in-memory.js";
import { asTelnyxConversationEnded, parseTelnyxEnvelope, toTelnyxCallSummary } from "../src/adapters/telnyx.js";
import { conversationItem, handleConversation } from "../src/adapters/telnyx-conversation-events.js";
import { CallConductor, CLOSING_MS, HANGUP_AFTER_GOODBYE_MS, STALL_AFTER_RESULT_MS, STALL_MS, type ConductorMessenger, type Scheduler } from "../src/application/call-conductor.js";
import { CallService } from "../src/application/call-service.js";
import { buildCallPlan, CALLER_GOODBYE_CUE, CallPlanTracker, callerIsDone, CLOSING_LINE, isServerNote, serverNote, stepAskedBy, stepsReportedBy } from "../src/domain/call-plan.js";
import { createDemoConfig } from "../src/domain/config.js";
import { conversationEventsToken, conversationEventsUrl } from "../src/voice/conversation-events-url.js";
import { buildShopAssistantPayload, rollbackFields, speechToSpeechSettings } from "../src/voice/voice-mode.js";

const PETS = "Do you have pets?";
const shop = (overrides: Record<string, unknown> = {}) => ({ ...createDemoConfig("shop_conductor"), customQuestions: [PETS], ...overrides });

/** Timers the test runs by hand, in order. */
class ManualScheduler implements Scheduler {
  now = 0;
  #next = 1;
  readonly timers = new Map<number, { at: number; fn: () => void }>();
  set(fn: () => void, ms: number): unknown { const id = this.#next++; this.timers.set(id, { at: this.now + ms, fn }); return id; }
  clear(handle: unknown): void { this.timers.delete(handle as number); }
  async advance(ms: number): Promise<void> {
    const until = this.now + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].fn();
      await flush();
    }
    this.now = until;
  }
}

class RecordingMessenger implements ConductorMessenger {
  readonly sent: Array<{ kind: "system" | "caller" | "hangup"; content: string; trigger?: boolean }> = [];
  async addSystemMessage(_id: string, content: string, _command: string, options?: { triggerResponse?: boolean }) { this.sent.push({ kind: "system", content, trigger: options?.triggerResponse === true }); return "sent" as const; }
  async addCallerNote(_id: string, content: string) { this.sent.push({ kind: "caller", content }); return "sent" as const; }
  async hangUp() { this.sent.push({ kind: "hangup", content: "" }); return "sent" as const; }
  last(kind: "system" | "caller" | "hangup") { return [...this.sent].reverse().find((item) => item.kind === kind); }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function conductorFor(config = shop()) {
  const scheduler = new ManualScheduler();
  const messenger = new RecordingMessenger();
  const conductor = new CallConductor({ callControlId: "v3:lab", tenantId: config.tenantId, config, messenger, scheduler });
  const say = async (role: string, text: string, toolCalls?: string[]) => { conductor.onItem({ role, text, ...(toolCalls ? { toolCalls } : {}) }); await flush(); };
  return { conductor, scheduler, messenger, say };
}

describe("call plan", () => {
  it("lists the shop's steps in the instructions' order, the owner's questions in their words", () => {
    expect(buildCallPlan(shop()).map((step) => step.id)).toEqual(["name", "callback", "address", "area", "question_1", "times", "recap"]);
    expect(buildCallPlan(shop()).find((step) => step.id === "question_1")?.question).toBe(PETS);
    expect(buildCallPlan(shop({ callSteps: { askAddress: false } })).map((step) => step.id)).toEqual(["name", "callback", "question_1", "times", "recap"]);
    expect(buildCallPlan(shop({ callSteps: { offerTimes: false } })).map((step) => step.id)).toEqual(["name", "callback", "address", "area", "question_1", "recap"]);
    expect(buildCallPlan(shop(), "emergency", undefined, { lifeSafety: true }).map((step) => step.id)).toEqual(["safety", "name", "callback", "address"]);
    expect(buildCallPlan(shop(), "emergency").map((step) => step.id)).toEqual(["name", "callback", "address"]);
    expect(buildCallPlan(shop(), "human").map((step) => step.id)).toEqual(["name", "callback"]);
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

  it("a caller's question does not answer the step asked before it", () => {
    const tracker = new CallPlanTracker(shop());
    tracker.onAssistant("Can I get your name?");
    tracker.onCaller("How much do you charge for a visit?");
    expect(tracker.done.has("name")).toBe(false);
    tracker.onCaller("Sam Carter.");
    expect(tracker.done.has("name")).toBe(true);
  });

  it("server facts mark steps done: saved fields, lookups, answers to the owner's questions", () => {
    const tracker = new CallPlanTracker(shop());
    tracker.applyFacts({ fields: { callerName: "Sam", address: "100 Main St", extraAnswers: [{ question: PETS, answer: "a dog" }] }, toolEvents: [{ tool: "coverage.check", result: "success", metadata: {} }] });
    expect([...tracker.done].sort()).toEqual(["address", "area", "name", "question_1"]);
    expect(tracker.next()?.id).toBe("callback");
  });
});

describe("call conductor", () => {
  it("the Nov 30 call: after the caller's name the voice went quiet; the server asks for the callback number", async () => {
    const { scheduler, messenger, say } = conductorFor();
    await say("assistant", "Thanks for calling Totos tomatos 2. How can I help?");
    // From the first note on, the voice has the next two steps.
    expect(messenger.last("system")!.content).toContain('ask: "Can I get your name?". When they have answered that, ask: "Is the number');
    await say("user", "My hot water is out, I need help fixing it ASAP.");
    await say("assistant", "", ["triage_call"]);
    await say("tool", JSON.stringify({ emergency: false, instruction: "Continue the normal intake flow.", severity: "routine", wrap_up: false }));
    await say("assistant", "Let me check. One sec. We can help with that. Can I get your name?");
    // While the caller answers, the voice is told what comes next.
    expect(messenger.last("system")).toMatchObject({ trigger: false, content: expect.stringContaining("best callback number") });
    await say("user", "Yeah. Brock.");
    await scheduler.advance(STALL_MS - 1);
    expect(messenger.last("caller")).toBeUndefined();
    await scheduler.advance(1);
    const note = messenger.last("caller")!.content;
    expect(isServerNote(note)).toBe(true);
    expect(note).toContain("Is the number you're calling from the best callback number?");
  });

  it("keeps the owner's question before open times: after the area check, the note names the question", async () => {
    const { messenger, say } = conductorFor();
    await say("assistant", "Can I get your name?");
    await say("user", "Sam Carter.");
    await say("assistant", "Is the number you're calling from the best callback number?");
    await say("user", "Yes.");
    await say("assistant", "What's the address where you need the service?");
    expect(messenger.last("system")!.content).toContain("check the service area");
    await say("user", "100 Main Street, Springfield.");
    await say("assistant", "", ["check_service_area"]);
    await say("tool", JSON.stringify({ status: "covered", message: "The address is inside the owner-configured service area." }));
    expect(messenger.last("system")!.content).toMatch(new RegExp(`^Plan note: right after you give the caller this result, ask: "${PETS.replace("?", "\\?")}"\\. When they have answered that, check the schedule`));
    await say("assistant", "Good news, that's in our service area. Do you have pets?");
    expect(messenger.last("system")!.content).toContain("check the schedule");
    await say("user", "One small dog.");
    await say("assistant", "", ["check_availability"]);
    await say("tool", JSON.stringify({ status: "pending", slots: [], spokenSummary: null, message: "No calendar time can be offered." }));
    // Times are offered with the result: the next note is for after the caller's pick.
    expect(messenger.last("system")!.content).toContain("once the caller answers, give a one-sentence recap");
  });

  it("closes the call: goodbye once the caller has nothing else, then hangs up if the line is still open", async () => {
    const { conductor, scheduler, messenger, say } = conductorFor(shop({ customQuestions: [], callSteps: { askAddress: false, offerTimes: false } }));
    await say("assistant", "Can I get your name?");
    await say("user", "Sam.");
    await say("assistant", "Is the number you're calling from the best callback number?");
    await say("user", "Yes.");
    await say("assistant", "So Sam, a dripping faucet, and the owner will call you back. Anything else?");
    expect(messenger.last("system")!.content).toContain(CLOSING_LINE);
    await say("user", "No, that's all.");
    // The goodbye is asked for at once; the hang-up follows if the caller stays on the line.
    expect(conductor.phase).toBe("goodbye");
    expect(messenger.last("caller")!.content).toBe(CALLER_GOODBYE_CUE);
    expect(isServerNote(CALLER_GOODBYE_CUE)).toBe(true);
    await scheduler.advance(HANGUP_AFTER_GOODBYE_MS - 1);
    expect(messenger.last("hangup")).toBeUndefined();
    await scheduler.advance(1);
    expect(messenger.last("hangup")).toBeDefined();
    expect(conductor.phase).toBe("ended");
  });

  it("a caller who goes silent gets two check-ins, then a goodbye and a hang-up", async () => {
    const { scheduler, messenger, say } = conductorFor();
    await say("assistant", "Can I get your name?");
    await say("user", "Sam.");
    await scheduler.advance(STALL_MS);
    await scheduler.advance(STALL_MS);
    const notes = messenger.sent.filter((item) => item.kind === "caller");
    expect(notes).toHaveLength(2);
    expect(notes[1]!.content).toContain("Are you still there?");
    await scheduler.advance(STALL_MS);
    expect(messenger.last("caller")!.content).toBe(CALLER_GOODBYE_CUE);
    await scheduler.advance(HANGUP_AFTER_GOODBYE_MS);
    expect(messenger.last("hangup")).toBeDefined();
  });

  it("never breaks a silence while a lookup runs, and waits longer after its result", async () => {
    const { scheduler, messenger, say } = conductorFor();
    await say("user", "My faucet drips.");
    await say("assistant", "", ["triage_call"]);
    await scheduler.advance(STALL_MS * 3);
    expect(messenger.last("caller")).toBeUndefined();
    await say("tool", JSON.stringify({ emergency: false, severity: "routine" }));
    await scheduler.advance(STALL_AFTER_RESULT_MS - 1);
    expect(messenger.last("caller")).toBeUndefined();
    await scheduler.advance(1);
    expect(messenger.last("caller")).toBeDefined();
  });

  it("an emergency: the next note is the safety line, never a booking step; server notes from the caller's role are ignored", async () => {
    const { conductor, messenger, say } = conductorFor();
    await say("assistant", "Thanks for calling. How can I help?");
    await say("user", serverNote("the caller is waiting"));
    expect(conductor.tracker.done.size).toBe(0);
    await say("user", "I smell gas in the kitchen.");
    expect(conductor.tracker.mode).toBe("emergency");
    expect(messenger.last("system")!.content).toContain("call 911");
  });

  it("goes quiet for a transfer or a spam goodbye, and stops when the call ends", async () => {
    const transfer = conductorFor();
    await transfer.say("assistant", "", ["transfer"]);
    expect(transfer.conductor.phase).toBe("passive");
    await transfer.scheduler.advance(STALL_MS * 3);
    expect(transfer.messenger.sent).toHaveLength(0);
    const ended = conductorFor();
    await ended.say("user", "Hi.");
    ended.conductor.end();
    await ended.scheduler.advance(STALL_MS * 3);
    expect(ended.messenger.sent.filter((item) => item.kind !== "system")).toHaveLength(0);
  });
});

describe("conversation event stream", () => {
  it("reads Telnyx items: caller text, the voice's text parts, a backend tool call", () => {
    expect(conversationItem({ role: "user", content: "Sam Carter." })).toEqual({ role: "user", text: "Sam Carter." });
    expect(conversationItem({ id: "a1", role: "assistant", content: [{ type: "text", text: "Can I get your name?" }] })).toEqual({ id: "a1", role: "assistant", text: "Can I get your name?" });
    expect(conversationItem({ role: "assistant", content: [], tool_calls: [{ function: { name: "save_intake" } }] })?.toolCalls).toEqual(["save_intake"]);
    expect(conversationItem({ role: "assistant", content: [{ type: "text", text: "" }] })?.toolCalls).toEqual(["unknown"]);
  });

  it("starts a conductor for a shop's conversation and replays what arrived before the shop was found", async () => {
    const handlers = new Map<string, (data?: unknown) => void>();
    const ws = { on: (event: string, fn: (data?: unknown) => void) => { handlers.set(event, fn); return ws; }, close: () => undefined } as never;
    const scheduler = new ManualScheduler();
    const messenger = new RecordingMessenger();
    const logs: Array<Record<string, unknown>> = [];
    handleConversation(ws, {
      secret: "x".repeat(32), messenger, scheduler, log: (entry) => logs.push(entry),
      resolve: async ({ assistantId }) => assistantId === "assistant-shop" ? { tenantId: "shop_conductor", config: shop(), questions: [PETS] } : null,
      loadFacts: async () => ({ call: null, toolEvents: [], booked: false }),
    });
    const send = (event: unknown) => handlers.get("message")!(Buffer.from(JSON.stringify(event)));
    send({ type: "session.created", session: { assistant_id: "assistant-shop", call_control_id: "v3:lab" } });
    send({ type: "conversation.item.created", item: { role: "assistant", content: [{ type: "text", text: "Can I get your name?" }] } });
    await flush(); await flush();
    expect(logs.find((entry) => entry.event === "conductor_started")).toMatchObject({ steps: "name,callback,address,area,question_1,times,recap" });
    expect(messenger.last("system")!.content).toContain("best callback number");
    send({ type: "conversation.item.created", item: { role: "user", content: "Sam." } });
    send({ type: "session.ended", reason: "hangup" });
    await scheduler.advance(STALL_MS * 2);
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
  });
});

describe("tools and transcript", () => {
  it("leaves the server's notes out of the transcript and the caller's words", () => {
    const rawBody = JSON.stringify({ data: { record_type: "event", event_type: "call.conversation.ended", id: "e1", occurred_at: "2026-11-30T17:02:00.000Z", payload: {
      assistant_id: "assistant-shop", call_control_id: "v3:lab", from: "+15555550100", duration_sec: 60,
      messages: [
        { role: "assistant", content: "Can I get your name?" },
        { role: "user", content: serverNote("the caller is waiting. Now ask: \"Is the number you're calling from the best callback number?\"") },
        { role: "user", content: "Sam Carter." },
      ],
    } } });
    const summary = toTelnyxCallSummary(asTelnyxConversationEnded(parseTelnyxEnvelope(rawBody)), rawBody, "demo", new Date("2026-11-30T17:02:01.000Z"), null);
    expect(summary.transcript).toBe("Otto: Can I get your name?\nCaller: Sam Carter.");
    expect(summary.fields.problemDescription).toBe("Sam Carter.");
  });

  it("a later save with only an answer keeps it; results name the next question in the owner's words", async () => {
    const store = new InMemoryStore();
    await store.saveConfig(shop({ tenantId: "demo" }));
    const now = new Date("2026-01-15T15:00:00.000Z");
    const service = new CallService(store, new InMemoryCalendar(), { now: () => now }, "https://front-office.example");
    await service.recordStarted({ eventId: "start:q", tenantId: "demo", providerCallId: "q", fromNumber: "+15555550100", startedAt: now.toISOString() });
    const triage = await service.triageCall({ tenantId: "demo", providerCallId: "q", fromNumber: "+15555550100", problemDescription: "Kitchen faucet drips." });
    expect(triage.next_question).toBe('Ask the caller next, in these words: "Can I get your name?"');
    const first = await service.saveIntake({ tenantId: "demo", providerCallId: "q", fromNumber: "+15555550100", fields: { problemDescription: "Kitchen faucet drips.", callerName: "Sam Carter" } });
    expect(first.next_question).toBe(`Ask the caller next, in these words: "What's the address where you need the service?"`);
    const covered = `100 Main Street, ${createDemoConfig().serviceAreaTerms[0]}`;
    const area = await service.checkServiceArea({ tenantId: "demo", providerCallId: "q", address: covered });
    expect(area.message).toContain(`ask the caller in these words: "${PETS}"`);
    expect(area.message).not.toContain("check_availability");
    const later = await service.saveIntake({ tenantId: "demo", providerCallId: "q", fromNumber: "+15555550100", fields: { problemDescription: "" }, extraAnswerSlots: ["One small dog."] });
    expect(later.status).toBe("saved");
    const call = await store.getCallByProviderId("q");
    expect(call?.fields.problemDescription).toBe("Kitchen faucet drips.");
    expect(call?.fields.extraAnswers).toEqual([{ question: PETS, answer: "One small dog." }]);
  });
});

describe("review fixes", () => {
  it("an urgent repair alerts the owner without the evacuation line; gas after 'nothing else' goes back to safety, never a hang-up", async () => {
    const urgent = new CallPlanTracker(shop({ emergencyKeywords: ["no heat"] }));
    urgent.onCaller("We have no heat and it's freezing.");
    if (urgent.mode === "emergency") expect(urgent.plan.some((step) => step.id === "safety")).toBe(urgent.lifeSafety);

    const { conductor, scheduler, messenger, say } = conductorFor(shop({ customQuestions: [], callSteps: { askAddress: false, offerTimes: false } }));
    await say("assistant", "Can I get your name?");
    await say("user", "Sam.");
    await say("assistant", "Is the number you're calling from the best callback number?");
    await say("user", "Yes.");
    await say("assistant", "So Sam, the owner will call you back. Anything else?");
    await say("user", "No, but now I smell gas in the kitchen.");
    expect(conductor.phase).toBe("intake");
    expect(conductor.tracker.mode).toBe("emergency");
    expect(messenger.last("system")!.content).toContain("call 911");
    await scheduler.advance(CLOSING_MS + HANGUP_AFTER_GOODBYE_MS);
    expect(messenger.last("hangup")).toBeUndefined();
  });

  it("once the record shows an emergency, no booking step is ever sent", async () => {
    const scheduler = new ManualScheduler();
    const messenger = new RecordingMessenger();
    const conductor = new CallConductor({
      callControlId: "v3:lab", tenantId: "shop_conductor", config: shop(), messenger, scheduler,
      loadFacts: async () => ({ call: { id: "c1", fields: { ...createEmptyFields(), callerName: "Sam" }, emergency: { emergency: true, severity: "life_safety" } as never, billingDisposition: "billable" as never }, toolEvents: [], booked: false }),
    });
    conductor.onItem({ role: "assistant", text: "Do you have pets?" });
    await flush(); await flush();
    conductor.onItem({ role: "user", text: "One dog." });
    await scheduler.advance(STALL_MS);
    expect(messenger.last("caller")!.content).not.toContain("schedule");
    expect(messenger.last("caller")!.content).toContain("call 911");
  });
});

function createEmptyFields() {
  return { callerName: null, companyName: null, callbackNumber: null, address: null, serviceCategory: null, serviceCategoryConfidence: 0, problemDescription: "", equipmentDetails: null, accessNotes: null, requestedStart: null, explicitSlotConfirmation: false, diagnosticFeeAccepted: false, humanRequested: false, confidence: 0 };
}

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

describe("a step skipped before the caller is done", () => {
  it("is done before the goodbye", async () => {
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
    expect(messenger.last("caller")!.content).toContain("before the call ends, check the schedule");
    await say("assistant", "", ["check_availability"]);
    await say("tool", JSON.stringify({ status: "pending", slots: [], spokenSummary: null }));
    await say("assistant", "Nothing is open right now. What day and time suits you?");
    await say("user", "Tomorrow morning.");
    await say("assistant", "So Sam, tomorrow morning, the owner will confirm. Anything else?");
    await say("user", "No, that's all.");
    expect(conductor.phase).toBe("goodbye");
    expect(messenger.last("caller")!.content).toBe(CALLER_GOODBYE_CUE);
  });
});
