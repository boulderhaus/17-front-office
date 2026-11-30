import type { BusinessConfig, CallRecord, ToolEvent } from "../domain/models.js";
import { askedQuestions } from "../domain/call-steps.js";
import { CALLER_GOODBYE_CUE, CallPlanTracker, isServerNote, saysGoodbye, serverNote, stallNote, steeringNote, type PlanStep } from "../domain/call-plan.js";
import { redactError } from "./retry.js";

/**
 * Keeps a speech-to-speech call on the shop's plan (domain/call-plan.ts). One conductor per live call, fed by
 * Telnyx's conversation event stream (adapters/telnyx-conversation-events.ts).
 *
 * What the lab calls (Nov 30) showed about NemotronLabs VoiceChat on Telnyx, and so what this does:
 * - A system message added mid-call (trigger_response false) is read on the voice's next turn. So while the caller
 *   answers, the conductor adds a plan note naming the step after the one just asked; the voice then asks it. This
 *   alone put the lab calls in the owner's order.
 * - Nothing tells the server in real time that the voice stopped talking: its words reach the stream only when the
 *   caller next speaks (or a tool runs). trigger_response on a system message starts no turn either; a message in
 *   the caller's role does. So when nothing has happened for STALL_MS since the caller's last words, the conductor
 *   adds a short serverNote in the caller's role that names what to do now. The transcript leaves those notes out.
 * - The closing: once the caller has nothing else, the voice is told to say goodbye, and the server hangs up if
 *   the call is still up a few seconds later.
 * The SAFETY rules in the instructions are never overridden: an emergency switches the plan to the safety line,
 * name, number and where they are, and the conductor only ever adds to what the voice says.
 */

export interface ConductorMessenger {
  addSystemMessage(callControlId: string, content: string, commandId: string, options?: { triggerResponse?: boolean }): Promise<"sent" | "call_ended" | "rejected">;
  addCallerNote(callControlId: string, content: string, commandId: string): Promise<"sent" | "call_ended" | "rejected">;
  hangUp(callControlId: string, commandId: string): Promise<"sent" | "call_ended" | "rejected">;
}

export interface ConductorFacts {
  call: Pick<CallRecord, "id" | "fields" | "emergency" | "billingDisposition"> | null;
  toolEvents: ReadonlyArray<Pick<ToolEvent, "tool" | "result" | "metadata">>;
  booked: boolean;
}

export interface Scheduler {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const realScheduler: Scheduler = {
  set: (fn, ms) => { const handle = setTimeout(fn, ms); handle.unref?.(); return handle; },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Silence after the caller's last words (or the last lookup's result) before the server breaks it. The voice takes
 * 1 to 7 s to start and talks 2 to 10 s, and its own words can't be timed, so this sits past most of its turns but
 * before Telnyx's 10 s idle hang-up (counted from the end of the voice's last words).
 */
export const STALL_MS = 9_000;
/** After a lookup's result: the voice speaks it first (up to about 10 s), so the wait is longer. */
export const STALL_AFTER_RESULT_MS = 12_000;
/** After the caller said they have nothing else: time for the voice's own goodbye before the server asks for it. */
export const CLOSING_MS = 7_000;
/**
 * After the server's goodbye cue: the call is ended if the caller is still on the line. The voice answers a
 * caller-role message 2 to 9 s later (lab calls), so this leaves it time to say goodbye.
 */
export const HANGUP_AFTER_GOODBYE_MS = 11_000;
/** After the voice's own goodbye reached the stream (the caller spoke over or after it). */
export const HANGUP_AFTER_HEARD_GOODBYE_MS = 4_000;
/** Server notes in a row with no word from the caller before the call is closed. */
export const MAX_SILENT_NUDGES = 2;
/** Bounds the notes one call can get. */
export const MAX_NUDGES = 8;

export interface ConversationItem {
  id?: string | undefined;
  role: string;
  text: string;
  /** Tool names, when the item is the voice's backend calling tools. */
  toolCalls?: string[] | undefined;
}

type Phase = "intake" | "closing" | "goodbye" | "passive" | "ended";

export class CallConductor {
  readonly tracker: CallPlanTracker;
  #phase: Phase = "intake";
  #timer: unknown = null;
  #toolsInFlight = 0;
  #lastSteer: string | null = null;
  #nudges = 0;
  #silentNudges = 0;
  #commands = 0;
  #goodbyeSaid = false;

  constructor(
    private readonly input: {
      callControlId: string;
      tenantId: string;
      config: Pick<BusinessConfig, "callSteps" | "customQuestions" | "emergencyKeywords" | "emergencyThreshold">;
      messenger: ConductorMessenger;
      scheduler?: Scheduler;
      /** The server's own record of the call; read before a note is written, never on the caller's turn. */
      loadFacts?: () => Promise<ConductorFacts>;
      log?: (entry: Record<string, unknown>) => void;
      /** The questions this call started with (the call record keeps them); default: the shop's list now. */
      questions?: readonly string[];
    },
  ) {
    this.tracker = new CallPlanTracker(input.config, input.questions);
  }

  get phase(): Phase {
    return this.#phase;
  }

  /** One conversation item from the event stream, in order. */
  onItem(item: ConversationItem): void {
    if (this.#phase === "ended") return;
    const text = item.text.trim();
    if (item.role === "assistant" && item.toolCalls?.length) {
      // The voice's backend started a lookup: nothing to break until its result is back.
      this.#toolsInFlight += item.toolCalls.length;
      this.#clear();
      if (item.toolCalls.some((name) => name === "transfer" || name === "mark_spam_call")) this.#become("passive");
      if (item.toolCalls.includes("hangup")) this.#become("ended");
      return;
    }
    if (item.role === "tool") {
      this.#toolsInFlight = Math.max(0, this.#toolsInFlight - 1);
      const body = parseBody(text);
      const tool = typeof body.__tool === "string" ? body.__tool : guessTool(body);
      const mode = this.tracker.mode;
      if (tool) this.tracker.onToolResult(tool, body);
      if (body.status === "marked") this.#become("passive");
      // A lookup the voice reports next (area, open times, a booking) or a turn to an emergency: say what follows
      // it. Open times wait on the caller's pick. Saves and routine triage need no note: the voice is mid-step.
      if (this.#phase === "intake") {
        if (this.tracker.asked === "times") void this.#steer(this.tracker.after("times"), "tool_result");
        else if (tool === "check_service_area" || tool === "book_slot" || this.tracker.mode !== mode) void this.#steer(this.tracker.next(), "tool_result", "after_result");
      }
      if (this.#toolsInFlight === 0) this.#arm(STALL_AFTER_RESULT_MS, "after_tool");
      return;
    }
    if (item.role === "user") {
      if (!text || isServerNote(text)) return;
      this.#silentNudges = 0;
      const wasRecap = this.tracker.asked === "recap";
      const mode = this.tracker.mode;
      const lifeSafety = this.tracker.lifeSafety;
      this.tracker.onCaller(text);
      if (this.tracker.mode !== mode || this.tracker.lifeSafety !== lifeSafety) {
        this.#log("conductor_mode", { mode: this.tracker.mode, lifeSafety: this.tracker.lifeSafety });
        if (this.tracker.mode === "emergency") {
          // Danger reported, even after "nothing else" or a goodbye: back to the safety plan, never a hang-up.
          if (this.#phase === "closing" || this.#phase === "goodbye") { this.#phase = "intake"; this.#goodbyeSaid = false; }
          void this.#steer(this.tracker.next(), "emergency");
          this.#arm(STALL_MS, "after_caller");
          return;
        }
      }
      if (this.#phase === "closing") { this.#arm(CLOSING_MS, "closing"); return; }
      if (this.#phase === "goodbye" && this.#goodbyeSaid) { this.#arm(2_500, "caller_after_goodbye"); return; }
      const missing = wasRecap && this.tracker.callerDone ? this.tracker.next() : null;
      if (missing && missing.kind !== "recap" && this.#phase === "intake" && this.#nudges < MAX_NUDGES) {
        // "Nothing else", but the voice skipped one of the shop's steps (open times, the owner's question): that
        // comes first, then the recap again.
        this.tracker.callerDone = false;
        this.tracker.done.delete("recap");
        this.#nudges += 1;
        void this.#send("nudge", { step: missing.id, why: "before_goodbye" }, () => this.input.messenger.addCallerNote(this.input.callControlId, serverNote(`before the call ends, ${missing.action}.`), this.#commandId("nudge")));
        this.#arm(STALL_MS, "after_nudge");
        return;
      }
      if (wasRecap && this.tracker.callerDone && this.#phase === "intake") {
        // The voice answered "nothing else" with "Okay, sounds good." on every lab call and never said goodbye, so
        // the goodbye is asked for right away, in the caller's role, while its reply is starting.
        this.#phase = "goodbye";
        this.#goodbyeSaid = true;
        this.#nudges += 1;
        void this.#send("nudge", { step: "goodbye", why: "caller_done" }, () => this.input.messenger.addCallerNote(this.input.callControlId, CALLER_GOODBYE_CUE, this.#commandId("nudge")));
        this.#arm(HANGUP_AFTER_GOODBYE_MS, "after_goodbye");
        return;
      }
      this.#arm(STALL_MS, "after_caller");
      return;
    }
    if (item.role === "assistant" && text) {
      // The voice's words arrive when the caller starts to answer (or a lookup starts): the caller is talking now.
      if (saysGoodbye(text) && (this.#phase !== "intake" || this.tracker.callerDone || this.tracker.next() === null)) {
        this.#goodbyeSaid = true;
        if (this.#phase !== "passive") this.#phase = "goodbye";
        this.#arm(HANGUP_AFTER_HEARD_GOODBYE_MS, "after_goodbye");
        return;
      }
      const asked = this.tracker.onAssistant(text);
      if (this.#phase === "intake") void this.#steer(asked ? this.tracker.after(asked) : this.tracker.next(), "assistant");
      this.#arm(STALL_MS, "after_assistant");
    }
  }

  /** The conversation ended (hang-up, transfer, time limit). */
  end(): void {
    this.#become("ended");
  }

  #become(phase: Phase): void {
    if (this.#phase === "ended") return;
    this.#phase = phase;
    if (phase === "passive" || phase === "ended") this.#clear();
  }

  async #steer(next: PlanStep | null, why: string, when: "after_answer" | "after_result" = "after_answer"): Promise<void> {
    // Sent at once: the voice starts its next turn about a second after the caller stops, and a note that lands
    // later only applies to the turn after (a lab call skipped a step that way). The record is read afterwards.
    const step = next && (this.tracker.done.has(next.id) || !this.tracker.plan.some((item) => item.id === next.id)) ? this.tracker.next() : next;
    const note = step || this.tracker.asked === "recap" ? steeringNote(step, this.tracker.closingLine(), when, step ? this.tracker.peekAfter(step) : null) : null;
    if (!note || note === this.#lastSteer || this.#phase !== "intake") { void this.#applyFacts(); return; }
    this.#lastSteer = note;
    await this.#send("steer", { step: step?.id ?? "goodbye", why }, () => this.input.messenger.addSystemMessage(this.input.callControlId, note, this.#commandId("steer"), { triggerResponse: false }));
    await this.#applyFacts();
  }

  #arm(ms: number, why: string): void {
    this.#clear();
    if (this.#phase === "passive" || this.#phase === "ended") return;
    this.#timer = (this.input.scheduler ?? realScheduler).set(() => { this.#timer = null; void this.#fire(why); }, ms);
  }

  #clear(): void {
    if (this.#timer !== null) (this.input.scheduler ?? realScheduler).clear(this.#timer);
    this.#timer = null;
  }

  async #fire(why: string): Promise<void> {
    if (this.#phase === "passive" || this.#phase === "ended" || this.#toolsInFlight > 0) return;
    if (this.#phase === "goodbye") {
      this.#become("ended");
      await this.#send("hangup", { why }, () => this.input.messenger.hangUp(this.input.callControlId, this.#commandId("hangup")));
      return;
    }
    if (this.#nudges >= MAX_NUDGES) return;
    await this.#applyFacts();
    // The call may have ended, been handed over, or moved on while its record was read.
    const phase = this.#phase as Phase;
    if (phase === "passive" || phase === "ended" || phase === "goodbye" || this.#toolsInFlight > 0 || this.#timer !== null) return;
    if (this.#phase === "closing" || this.#silentNudges >= MAX_SILENT_NUDGES) {
      this.#phase = "goodbye";
      this.#goodbyeSaid = true;
      this.#nudges += 1;
      await this.#send("nudge", { step: "goodbye", why }, () => this.input.messenger.addCallerNote(this.input.callControlId, CALLER_GOODBYE_CUE, this.#commandId("nudge")));
      this.#arm(HANGUP_AFTER_GOODBYE_MS, "after_goodbye");
      return;
    }
    const step = this.tracker.next();
    this.#nudges += 1;
    this.#silentNudges += 1;
    await this.#send("nudge", { step: step?.id ?? "goodbye", why }, () => this.input.messenger.addCallerNote(this.input.callControlId, serverNote(stallNote(step, this.tracker.closingLine())), this.#commandId("nudge")));
    if (!step) {
      this.#phase = "goodbye";
      this.#goodbyeSaid = true;
      this.#arm(HANGUP_AFTER_GOODBYE_MS, "after_goodbye");
      return;
    }
    this.#arm(STALL_MS, "after_nudge");
  }

  async #applyFacts(): Promise<void> {
    if (!this.input.loadFacts) return;
    try {
      const facts = await this.input.loadFacts();
      this.tracker.applyFacts({
        fields: facts.call?.fields,
        toolEvents: facts.toolEvents,
        emergency: facts.call?.emergency?.emergency === true,
        lifeSafety: facts.call?.emergency?.severity === "life_safety",
        booked: facts.booked,
      });
      if (facts.call?.billingDisposition === "spam_excluded") this.#become("passive");
    } catch (error) {
      this.#log("conductor_facts_failed", { error: redactError(error) });
    }
  }

  async #send(kind: "steer" | "nudge" | "hangup", detail: Record<string, unknown>, send: () => Promise<"sent" | "call_ended" | "rejected">): Promise<void> {
    try {
      const result = await send();
      this.#log(`conductor_${kind}`, { ...detail, result });
      if (result === "call_ended") this.#become("ended");
    } catch (error) {
      this.#log(`conductor_${kind}_failed`, { ...detail, error: redactError(error) });
    }
  }

  #commandId(kind: string): string {
    this.#commands += 1;
    return `otto-conductor-${kind}-${this.#commands}`;
  }

  #log(event: string, detail: Record<string, unknown>): void {
    // Step names and outcomes only: never the caller's words.
    this.input.log?.({ level: event.endsWith("_failed") ? "warn" : "info", event, tenantId: this.input.tenantId, ...detail });
  }
}

/** The questions a call's conductor follows: the list the call record kept, else the shop's list now. */
export function conductorQuestions(call: Pick<CallRecord, "fields"> | null, config: Pick<BusinessConfig, "customQuestions">): string[] {
  return askedQuestions(call?.fields ?? {}, config);
}

function parseBody(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** A tool result on the stream carries no tool name; our results are recognisable by their shape. */
function guessTool(body: Record<string, unknown>): string | null {
  if ("severity" in body && "emergency" in body) return "triage_call";
  if (body.status === "covered" || body.status === "outside" || body.status === "unconfigured" || body.status === "incomplete") return "check_service_area";
  if ("slots" in body || "spokenSummary" in body) return "check_availability";
  if (body.status === "saved" && "missing" in body) return "save_intake";
  if ("transferAvailable" in body) return "request_human";
  if (body.status === "confirmed" || body.status === "pending_owner") return "book_slot";
  return null;
}
