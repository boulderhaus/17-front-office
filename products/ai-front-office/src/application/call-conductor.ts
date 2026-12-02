import type { BusinessConfig, CallRecord, CollectedCallFields, ToolEvent } from "../domain/models.js";
import { askedQuestions } from "../domain/call-steps.js";
import { CALLER_GOODBYE_CUE, callerIsDone, EMERGENCY_GOODBYE_LINE, GOODBYE_LINE, callerIsLeaving, CallPlanTracker, EMERGENCY_DONE_NOTE, FORCE_TURN_LINE, givesSafetyInstruction, isServerNote, OFFICE_PREFIX, saysGoodbye, stepAskedBy, stepsReportedBy, steeringNote, type PlanStep, type PlanStepId } from "../domain/call-plan.js";
import { answerForStep, isNonAnswer, problemFromOpening, problemWords } from "../domain/intake-extract.js";
import { asksVisitTime, nameAnswerOk, nameInPassing, namesDayOrTime, withPreference } from "../domain/pipeline-captures.js";
import { voiceAscii } from "../voice/voice-ascii.js";
import { redactError } from "./retry.js";

/**
 * Keeps a speech-to-speech call on the shop's plan (domain/call-plan.ts). One conductor per live call, fed by
 * Telnyx's conversation event stream (adapters/telnyx-conversation-events.ts).
 *
 * What the Nov 30 lab calls showed about NemotronLabs VoiceChat on Telnyx, and so what this does:
 * - A system message added mid-call (trigger_response false) is read on the voice's next turn. So while the caller
 *   answers, the conductor adds one OFFICE note naming the next step; the voice asks it. Notes go only as system
 *   context (dressed as the caller, they were answered like a caller: "Okay, I'll be here."), one step at a time,
 *   and again only when the step changes.
 * - The voice's words reach the stream only when the caller next speaks (or a tool runs), so the server times its
 *   silence from when the voice should have finished: its start delay (p90 5 s) plus its words at 2.7 a second plus
 *   3 s. A note never goes while the voice is mid-turn (10 of 17 did, and caused repeats, the gas-leak loop among
 *   them). To make the voice take a turn the server adds "Hello?" in the caller's role, which its prompt answers by
 *   asking what it needs.
 * - A line the voice says twice stops the nudging and moves the plan on (in an emergency: the safety line once, then
 *   the name and number, else the owner's callback).
 * - The server captures the data: each step's answer is saved as the caller gives it, the problem is triaged at once
 *   (an emergency alerts the owner the moment the caller says it, not when the voice gets round to a tool), and the
 *   address is checked against the area, so the voice never stops to run a save.
 * - The server owns the ending: once the plan is done the voice is told to say goodbye in its own words, the
 *   caller-goodbye cue follows if needed, and the server hangs up a few seconds after the goodbye. A caller who
 *   speaks again cancels the hang-up; the voice's goodbye reaching the stream means the caller has started to talk,
 *   so the hang-up then waits for their words. A lookup run while the call closes delays the hang-up, never cancels it.
 * - A caller who has to go mid-call ("Actually I gotta go, bye.") gets a short goodbye, never more questions.
 * The SAFETY rules in the voice's prompt are never overridden: an emergency switches the plan to the safety line,
 * name, number and where they are, and the conductor only ever adds to what the voice says.
 */

export interface ConductorMessenger {
  addSystemMessage(callControlId: string, content: string, commandId: string, options?: { triggerResponse?: boolean }): Promise<"sent" | "call_ended" | "rejected">;
  addCallerNote(callControlId: string, content: string, commandId: string): Promise<"sent" | "call_ended" | "rejected">;
  hangUp(callControlId: string, commandId: string): Promise<"sent" | "call_ended" | "rejected">;
}

/**
 * A conductor that only listens: notes to the voice are dropped (reported "sent", so nothing retries), the hang-up still
 * goes. For a speaking model that loses the conversation when the server adds messages to it (OpenAI GPT-Live, Dec 1).
 */
export function listenOnlyMessenger(inner: ConductorMessenger): ConductorMessenger {
  return {
    addSystemMessage: async () => "sent",
    addCallerNote: async () => "sent",
    hangUp: (callControlId, commandId) => inner.hangUp(callControlId, commandId),
  };
}

/** The server's own saves and lookups for this call (CallService), so the voice's backend never has to stop for them. */
export interface ConductorRecorder {
  /** save_intake's own path: idempotent, merges with what is saved. */
  saveIntake(input: { fields: Partial<Pick<CollectedCallFields, "callerName" | "callbackNumber" | "address" | "problemDescription" | "accessNotes">>; extraAnswerSlots?: ReadonlyArray<string | null> }): Promise<void>;
  /** triage_call's own path: an emergency queues the owner's alert at once. */
  triage(words: string): Promise<{ emergency: boolean; severity: string } | null>;
  /** check_service_area's own path. */
  checkServiceArea(address: string): Promise<{ status: string } | null>;
  /** The number the call came from, for "yes, this number". */
  callerId(): Promise<string | null>;
  /**
   * The voice gave the safety instruction (leave, call 911 or the gas utility) for words triage did not catch: the
   * call becomes life-safety and the owner is alerted, so what the voice implied is true. `problem` is the caller's
   * words about it, when the record has none. True once the alert is queued.
   */
  raiseSafetyAlert?(problem: string | null): Promise<boolean>;
}

export interface ConductorFacts {
  call: Pick<CallRecord, "id" | "fields" | "emergency" | "billingDisposition"> | null;
  toolEvents: ReadonlyArray<Pick<ToolEvent, "tool" | "result" | "metadata">>;
  booked: boolean;
}

export interface Scheduler {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
  /** Milliseconds now; Date.now() when absent. */
  clock?(): number;
}

export const realScheduler: Scheduler = {
  set: (fn, ms) => { const handle = setTimeout(fn, ms); handle.unref?.(); return handle; },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  clock: () => Date.now(),
};

/** The voice's start after a turn (Nov 30 lab calls: median 2.5 s, p90 5.0 s). */
export const VOICE_START_P90_MS = 5_000;
/** How fast the voice talks. */
export const VOICE_WORDS_PER_SECOND = 2.7;
/** After the voice should have finished: how long a silence the server lets run before it acts. */
export const AFTER_VOICE_GRACE_MS = 3_000;
/** The few words of acknowledgement the voice puts before a question. */
export const ACK_WORDS = 3;
/** The quoted goodbye plus a few words of acknowledgement before it. */
export const GOODBYE_WORDS = ACK_WORDS + 11;
/**
 * After the caller says they are done: the voice's goodbye starts about 2 s later (5 s at p90) and takes about 4 s,
 * so the server hangs up at 10 s. The Dec 1 lab call's 13 s left 10 s of silence after a short reply.
 */
export const HANGUP_AFTER_CALLER_DONE_MS = 10_000;
/** A recap's length in words: name, problem, address, callback and times, then "Anything else?". */
export const RECAP_WORDS = 40;
/** When the voice should have finished saying `words` words, counted from the moment its turn was set off. */
export function voiceDoneMs(words: number): number {
  return VOICE_START_P90_MS + Math.round((words / VOICE_WORDS_PER_SECOND) * 1000) + AFTER_VOICE_GRACE_MS;
}
/**
 * The voice's words reach the stream when the caller starts to answer, or when its backend starts a lookup while it is
 * still talking. A note waits this long after them: if a lookup follows at once, the voice is mid-turn and the note
 * is dropped (the lookup's result names the next question, and the next note goes when the caller answers).
 */
export const STEER_HOLD_MS = 350;
/** A voice turn that started and never reported its end is taken as over after this (a lost end frame never stalls the call). */
export const VOICE_TURN_MAX_MS = 20_000;
/** The voice's last words arrived as the caller started to answer: the caller's words should follow within this. */
export const CALLER_ANSWER_MS = 12_000;
/** After the caller-goodbye cue: the call is ended if nothing else happens (the voice's goodbye may never reach us). */
export const HANGUP_AFTER_GOODBYE_MS = 11_000;
/** After the voice's goodbye ended, as Telnyx's end frame reports it (within the plan's 4 to 6 s). */
export const HANGUP_AFTER_HEARD_GOODBYE_MS = 5_000;
/**
 * After the voice's goodbye arrived as a conversation item: it reaches the stream when the caller starts to talk, so
 * the hang-up waits for their words (a "bye" back hangs up 2.5 s after it, anything else reopens the call), and only
 * hangs up on its own if no words come. A caller who starts "Oh wait, one more thing..." is never cut off at 5 s.
 */
export const HANGUP_AFTER_GOODBYE_ITEM_MS = CALLER_ANSWER_MS;
/** A backend lookup whose result never reached the stream is taken as finished after this (a lost result never stalls the call). */
export const TOOL_RESULT_MAX_MS = 12_000;
/** The caller said goodbye back after the voice's goodbye. */
export const HANGUP_AFTER_CALLER_BYE_MS = 2_500;
/** Forced turns in a row with no word from the caller before the call is closed (each one sets off the voice, which restarts Telnyx's 30 s idle clock). */
export const MAX_SILENT_NUDGES = 2;
/** Tries at queuing the owner's emergency alert from the conductor (the backend's after-call triage is the backstop). */
export const MAX_ALERT_TRIES = 4;
/** Bounds the forced turns one call can get. */
export const MAX_NUDGES = 8;
/** A spoken line, repeated, that counts as a loop: statements at once, a question the third time. */
const LOOP_QUESTION_REPEATS = 3;

export interface ConversationItem {
  id?: string | undefined;
  role: string;
  text: string;
  /** Tool names, when the item is the voice's backend calling tools. */
  toolCalls?: string[] | undefined;
}

type Phase = "intake" | "closing" | "goodbye" | "passive" | "ended";

/** What the office found for an address, for the voice to pass on. */
const AREA_HEARD: Readonly<Record<string, string>> = {
  covered: "The office checked: that address is in the service area.",
  // No times follow (the plan skips them): on a real call "the owner will confirm it" was followed by three times.
  outside: "The office checked: that address may be outside the service area, so the owner will confirm coverage and call them back.",
  unconfigured: "The owner will confirm the address is in the service area and call them back.",
};
/** The steps whose answers the server saves itself. */
/** The voice asking who it is talking to without the word "name" (pipeline calls). */
const PIPELINE_NAME_ASK = /\b(?:who (?:should i say|am i (?:speaking|talking) (?:with|to)|do i have|is (?:this|calling))|who'?s calling|and you are)\b/i;
/** Pipeline calls: a question for each intake goal, in any wording the voice uses (audit B4). */
const PIPELINE_GOAL_ASKS: ReadonlyArray<readonly [PlanStepId, RegExp]> = [
  ["name", PIPELINE_NAME_ASK],
  ["callback", /\b(?:(?:best|good|right) (?:way|number) to (?:reach|call)|reach you (?:on|at)|this number you(?:'re| are) on|number you(?:'re| are) (?:calling|on)|call(?:ing)? you back on|good (?:number|one) for (?:a |the )?call ?back)\b/i],
  ["address", /\b(?:what(?:'s| is) the address|where(?:'s| is) the (?:house|home|place|property|job)|where (?:would|should|do) (?:we|they|the owner|he|she) (?:come|go|be coming)|coming out to|(?:what|which) (?:town|city|street)|where are you located|where do you live)\b/i],
];
/** A caller giving their number unasked ("this number's the best one to call back"). */
const VOLUNTEERED_NUMBER = /\b(?:this|my) (?:number|one|cell)(?:'s| is)? (?:the )?(?:best|good|fine)\b|\bcall (?:me )?back (?:at|on) (?:this|my)\b|\b\d{3}[\s.-]?\d{3}[\s.-]?\d{4}\b/i;
const CAPTURED_STEPS: ReadonlySet<PlanStepId> = new Set(["name", "callback", "problem", "address", "question_1", "question_2", "question_3"]);

/**
 * Asked when the address had no city or zip code. A zip code in the answer still counts. Never "ZIP" in capitals:
 * the voice spelled it out, "Z P Y code", on a real call (walk 12).
 */
export const ADDRESS_CITY_QUESTION = "What city is that in?";
/** Times the city is asked for before the owner is left to confirm the area. */
const MAX_CITY_ASKS = 2;

function wordCount(text: string | undefined | null): number {
  return text?.match(/[A-Za-z0-9']+/g)?.length ?? 0;
}

/** A spoken line as compared for repeats: no leading acknowledgement, no punctuation. */
function lineKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9' ]/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^(?:(?:okay|ok|alright|all right|got it|good|great|thanks|thank you|sure|right|so)\s+)+/, "");
}

export class CallConductor {
  readonly tracker: CallPlanTracker;
  #phase: Phase = "intake";
  #timer: unknown = null;
  #held: unknown = null;
  #toolsInFlight = 0;
  #voiceSpeaking = false;
  #voiceText = "";
  #lastSteerKey: string | null = null;
  #nudges = 0;
  #silentNudges = 0;
  #commands = 0;
  #goodbyeCueSent = false;
  #voiceGoodbye = false;
  #alerted = false;
  #alerting = false;
  /** The caller's words that raised the emergency: an alert that failed is retried with these, not later small talk. */
  #alertWords: string | null = null;
  /** Danger reported while an alert was being queued: queued right after it. */
  #alertQueued: string | null = null;
  #alertTries = 0;
  /** The last alert was for a life-safety emergency (an urgent one escalates when danger is reported later). */
  #alertedLifeSafety = false;
  #loops = 0;
  #loopBlocked: PlanStepId | "goodbye" | null = null;
  readonly #spoken = new Map<string, number>();
  readonly #reasked = new Set<PlanStepId>();
  /** Pipeline calls: the voice's last question asked when the visit should be; the caller's answer is their preference. */
  #visitTimeAsked = false;
  #addressPending: string | null = null;
  /** Times the city was asked for (an address with no city or zip code). */
  #cityAsks = 0;
  /** The caller's opening words about the problem: their answer to "How can I help?" and what they add before the first step. */
  readonly #problemLines: string[] = [];
  /** The problem last saved from those words. */
  #savedProblem: string | null = null;
  /** The owner's alert for the voice's own safety instruction: being queued, and how many tries so far. */
  #voiceAlerting = false;
  #voiceAlertTries = 0;
  /** When the backend's last lookup started. */
  #toolStartedAt = 0;
  /** Forced turns sent whose "Hello?" has not come back on the stream yet; a "Hello?" beyond them is the caller's. */
  #forcedPending = 0;
  readonly #startedAt: number;

  constructor(
    private readonly input: {
      callControlId: string;
      tenantId: string;
      config: Pick<BusinessConfig, "callSteps" | "customQuestions" | "emergencyKeywords" | "emergencyThreshold">;
      messenger: ConductorMessenger;
      scheduler?: Scheduler;
      /** The server's own record of the call; read after a note is written, never on the caller's turn. */
      loadFacts?: () => Promise<ConductorFacts>;
      /** Saves, triage and the area check, run by the server. Without it the voice's backend runs them. */
      recorder?: ConductorRecorder;
      log?: (entry: Record<string, unknown>) => void;
      /** The questions this call started with (the call record keeps them); default: the shop's list now. */
      questions?: readonly string[];
      /**
       * A custom-voice-pipeline call (voice v5): its talking model has no save_intake, so the server also takes down a
       * name given in passing and the preferred visit time. Absent: exactly the conductor every other voice has.
       */
      pipeline?: { notCallerNames?: () => readonly string[] };
    },
  ) {
    this.tracker = new CallPlanTracker(input.config, input.questions);
    this.#startedAt = this.#now();
  }

  get phase(): Phase {
    return this.#phase;
  }

  /** One conversation item from the event stream, in order. */
  onItem(item: ConversationItem): void {
    if (this.#phase === "ended") return;
    const text = item.text.trim();
    if (item.role === "assistant" && item.toolCalls?.length) {
      // The voice's backend started a lookup: nothing to break until its result is back, and a note held for the
      // voice's words is dropped (it is still talking). Its result re-arms the clock, in any phase; a result that
      // never comes is given up on after TOOL_RESULT_MAX_MS, so a closing call still hangs up.
      this.#toolsInFlight += item.toolCalls.length;
      this.#toolStartedAt = this.#now();
      this.#dropHeld();
      if (item.toolCalls.some((name) => name === "transfer" || name === "mark_spam_call")) this.#become("passive");
      if (item.toolCalls.includes("hangup")) this.#become("ended");
      this.#arm(TOOL_RESULT_MAX_MS, "tool_lost");
      return;
    }
    if (item.role === "tool") return this.#onToolResult(text);
    if (item.role === "user") return this.#onCaller(text);
    if (item.role === "assistant" && text) this.#onVoice(text);
  }

  /**
   * The voice started a turn, streamed some of its words, or finished (response.created, response.text.delta and an
   * end frame on the stream, when Telnyx sends them as they happen). Mid-turn nothing is sent; once it ends, the
   * silence is timed from there, and a goodbye in its words starts the hang-up.
   */
  onVoiceTurn(event: "start" | "text" | "end", text = ""): void {
    if (this.#phase === "ended" || this.#phase === "passive") return;
    if (event === "start") {
      this.#voiceSpeaking = true;
      this.#voiceText = "";
      // Nothing goes over the voice; if its end never comes, the turn is taken as over after VOICE_TURN_MAX_MS.
      if (this.#phase === "intake" || this.#phase === "closing") this.#arm(VOICE_TURN_MAX_MS, "voice_turn_timeout");
      return;
    }
    if (event === "text") { this.#voiceText += text; return; }
    this.#voiceSpeaking = false;
    const said = this.#voiceText.trim();
    this.#voiceText = "";
    if (said && this.#phase === "intake") this.#voiceSafety(said);
    if (said && saysGoodbye(said) && this.#closingReached()) return this.#heardGoodbye(HANGUP_AFTER_HEARD_GOODBYE_MS, "after_voice_goodbye");
    if (this.#phase === "intake" || this.#phase === "closing") this.#arm(this.#phase === "closing" ? AFTER_VOICE_GRACE_MS : AFTER_VOICE_GRACE_MS + 2_000, "after_voice_end");
  }

  /** The conversation ended (hang-up, transfer, time limit). */
  end(): void {
    this.#become("ended");
  }

  #onToolResult(text: string): void {
    this.#toolsInFlight = Math.max(0, this.#toolsInFlight - 1);
    const body = parseBody(text);
    const tool = typeof body.__tool === "string" ? body.__tool : guessTool(body);
    if (tool) this.tracker.onToolResult(tool, body);
    if (body.status === "marked") this.#become("passive");
    if (this.#toolsInFlight > 0) return;
    // No note now: the voice is about to speak the result, which already names the next question (next_question).
    // The clock is re-armed in every phase: a lookup while the call closes only delays the goodbye or the hang-up.
    const said = [body.say, body.spokenSummary, body.next_question].filter((value): value is string => typeof value === "string").join(" ");
    if (this.#phase === "intake") this.#arm(voiceDoneMs(Math.max(15, wordCount(said))), "after_tool");
    else if (this.#phase === "closing") this.#arm(voiceDoneMs(Math.max(6, wordCount(said))), "closing");
    else if (this.#phase === "goodbye") this.#arm(Math.max(HANGUP_AFTER_HEARD_GOODBYE_MS, voiceDoneMs(wordCount(said))), "after_tool_goodbye");
  }

  #onCaller(text: string): void {
    this.#voiceSpeaking = false;
    // The caller's words settle what comes next; a note still held from the voice's words would be stale.
    this.#dropHeld();
    // The caller's own "Hello?" (not one of ours coming back): they are there and waiting. It answers nothing, but it
    // is not silence, and after a goodbye it means they are still on the line.
    const callersHello = text === FORCE_TURN_LINE && this.#forcedPending === 0;
    // The server's own "Hello?" and goodbye cue, and old notes, carry nothing.
    if (!callersHello && (!text || isServerNote(text))) {
      if (text === FORCE_TURN_LINE) this.#forcedPending -= 1;
      return;
    }
    this.#silentNudges = 0;
    if (this.#phase === "passive") return;
    if (this.#phase === "closing" || this.#phase === "goodbye") {
      const leaving = !callersHello && (callerIsDone(text) || saysGoodbye(text));
      if (leaving && !this.#emergencyIn(text)) {
        // Goodbye back: hang up shortly once the voice has said its own (or was cued to).
        if (this.#voiceGoodbye || this.#goodbyeCueSent) this.#arm(HANGUP_AFTER_CALLER_BYE_MS, "caller_bye");
        return;
      }
      // One more thing (or danger): the hang-up is off, and the call goes back to the plan.
      this.#clear();
      this.#phase = "intake";
      this.#goodbyeCueSent = false;
      this.#voiceGoodbye = false;
      this.#loopBlocked = null;
      this.#lastSteerKey = null;
      this.tracker.callerDone = false;
      this.tracker.done.delete("recap");
      this.#log("conductor_reopened", {});
    }
    if (callersHello || isNonAnswer(text)) { this.#arm(voiceDoneMs(ACK_WORDS + 8), "after_caller"); return; }
    // The caller has to go ("Actually I gotta go, bye."): a short goodbye, never more questions, and nothing they said
    // is taken as an answer.
    if (this.tracker.asked !== "recap" && callerIsLeaving(text) && !this.#emergencyIn(text)) return this.#callerLeaving();
    const asked = this.tracker.asked;
    const mode = this.tracker.mode;
    const lifeSafety = this.tracker.lifeSafety;
    // Before the voice asks any step, the caller is still saying what the problem is ("I need your help." then "There's a
    // smell in the house, maybe gas."): all of it is the problem, never only the first line, never the whole call.
    const problemTurn = !asked && !this.tracker.started && this.tracker.mode !== "emergency";
    if (problemTurn) this.#problemLines.push(text);
    this.tracker.onCaller(text);
    if (this.tracker.mode !== mode || this.tracker.lifeSafety !== lifeSafety) {
      this.#log("conductor_mode", { mode: this.tracker.mode, lifeSafety: this.tracker.lifeSafety });
      if (this.tracker.mode === "emergency") {
        // The owner's alert goes now, from the caller's own words, not when the voice gets round to a tool.
        const problem = problemTurn ? this.#problemText() : "";
        this.#alert(problem && this.#emergencyIn(problem) ? problem : text);
        this.#loopBlocked = null;
        void this.#steer(this.tracker.next(), "emergency");
        this.#arm(voiceDoneMs(30), "after_caller");
        return;
      }
    }
    // An alert that could not be queued is tried again on the caller's next words (with the words that raised it).
    // A life-safety escalation that did not go through is retried the same way; a few tries at most.
    const owed = !this.#alerted || (this.tracker.lifeSafety && !this.#alertedLifeSafety);
    // The call may already be an emergency from its record (the backend's triage) with no alert of ours: the caller's
    // own danger words raise it then.
    const words = this.#emergencyIn(text) ? text : this.#alertWords;
    if (this.tracker.mode === "emergency" && owed && !this.#alerting && words && this.#alertTries < MAX_ALERT_TRIES) this.#alert(words);
    // The voice's safety line raised the call and its alert failed: tried again now.
    else if (this.#voiceAlertTries > 0 && this.tracker.mode === "emergency" && this.tracker.lifeSafety) this.#raiseVoiceSafetyAlert();
    // The caller's opening words: the problem, saved and triaged by the server itself, again as they add to it. A caller
    // who asked for a person first ("Can I talk to the owner? My heater's out.") has the rest of their words kept.
    const opening = problemTurn && this.tracker.mode !== "emergency" ? this.#problemText() : null;
    if (opening && wordCount(opening) >= 3 && opening !== this.#savedProblem) {
      this.#savedProblem = opening;
      if (this.tracker.mode === "human") this.tracker.done.add("problem");
      void this.#record("problem", async (recorder) => {
        await recorder.saveIntake({ fields: { problemDescription: opening } });
        await this.#triageProblem(recorder, opening);
      });
    }
    const capturing = asked && asked !== "recap" && this.tracker.done.has(asked) ? this.#capture(asked, text) : null;
    this.#volunteered(text, asked);
    if (asked === "recap" && this.tracker.callerDone && this.#phase === "intake") return this.#close();
    const next = this.tracker.next();
    // A plan with no recap (an emergency's) is done once its last answer is in: the goodbye, never a forced "Hello?".
    // Only once that answer held something: one that did not is asked again instead.
    if (!next && this.tracker.mode === "emergency" && this.#phase === "intake") {
      if (!capturing) return this.#close();
      this.#arm(voiceDoneMs(ACK_WORDS + 8), "after_caller");
      void capturing.then(() => { if (this.#phase === "intake" && this.tracker.mode === "emergency" && this.tracker.next() === null) this.#close(); });
      return;
    }
    if (next?.id !== "area" || !this.input.recorder) void this.#steer(next, "caller");
    // A recap runs long (name, problem, address, number, times): about 40 words on the Dec 1 lab call, where the
    // shorter estimate put a "Hello?" over it.
    this.#arm(voiceDoneMs(next?.kind === "recap" ? RECAP_WORDS : ACK_WORDS + wordCount(next?.question ?? next?.action)), "after_caller");
  }

  /**
   * Pipeline calls only (voice v5): what the caller gave that the talking model's save_intake used to hold. A name in
   * first-person self-identification, and their answer to the voice's question about when the visit should be (their own
   * words after "Prefers:", added to the access notes already there).
   */
  #volunteered(text: string, asked: PlanStepId | null): void {
    const pipeline = this.input.pipeline;
    if (!pipeline || !this.input.recorder || this.tracker.mode !== "normal") return;
    if (asked !== "name" && !this.tracker.done.has("name")) {
      const name = nameInPassing(text, pipeline.notCallerNames?.() ?? []);
      if (name) {
        this.tracker.done.add("name");
        void this.#record("name", (recorder) => recorder.saveIntake({ fields: { callerName: name } }));
      }
    }
    // Audit B4 / gate (Dec 2): a number or a street address given before it was asked is captured too, and its
    // step done, so it is never asked for again.
    for (const step of ["callback", "address"] as const) {
      if (asked === step || this.tracker.done.has(step) || !this.tracker.plan.some((item) => item.id === step)) continue;
      const given = step === "callback" ? VOLUNTEERED_NUMBER.test(text) : /\d/.test(answerForStep("address", text)?.address ?? "");
      if (!given) continue;
      this.tracker.done.add(step);
      void this.#record(step, async (recorder) => {
        const answer = answerForStep(step, text, { callerId: await recorder.callerId() });
        // Nothing usable after all ("my cell's fine" from a withheld number): the step stays to ask.
        if (!answer || answer.callbackDeclined || !(answer.callbackNumber || answer.address)) { this.tracker.done.delete(step); return; }
        await this.#capture(step, text);
      });
    }
    if (!this.#visitTimeAsked || isNonAnswer(text)) return;
    // A question back is a preference when it names a time ("Could you do Friday?"); any other question waits.
    if (/\?\s*$/.test(text) && !namesDayOrTime(text)) return;
    this.#visitTimeAsked = false;
    void this.#record("times", async (recorder) => {
      const facts = await this.input.loadFacts?.().catch(() => null);
      await recorder.saveIntake({ fields: { accessNotes: withPreference(facts?.call?.fields.accessNotes ?? null, text) } });
    });
  }

  /** The caller's words about the problem so far, without fillers or bare asks for help (domain/intake-extract.ts). */
  #problemText(): string {
    // A caller who asked for a person: the ask itself is no problem ("Can I talk to the owner? My heater's out.").
    const lines = this.tracker.mode === "human" ? this.#problemLines.map((line) => problemFromOpening(line) ?? "") : this.#problemLines;
    return problemWords(lines.filter(Boolean));
  }

  /**
   * The voice told the caller to leave or call 911 or the gas utility (its prompt's safety rule) for words the triage
   * did not catch ("not sure what this smell is"). The server takes it at its word: the call becomes a life-safety one
   * and the owner is alerted, so nothing the voice implied is untrue. Once per call; never when already alerted so.
   */
  #voiceSafety(text: string): void {
    if (!givesSafetyInstruction(text)) return;
    const wasLifeSafety = this.tracker.mode === "emergency" && this.tracker.lifeSafety;
    if (!wasLifeSafety) {
      this.tracker.escalate();
      this.#loopBlocked = null;
      this.#log("conductor_mode", { mode: this.tracker.mode, lifeSafety: this.tracker.lifeSafety, source: "voice_safety" });
    }
    // The safety words were just said.
    this.tracker.skip("safety");
    // The caller's own danger words already raised (or are raising) the life-safety alert.
    if (wasLifeSafety && this.#alerting) return;
    this.#raiseVoiceSafetyAlert();
  }

  /** The owner's alert for the voice's safety line; a failed one is tried again (the caller's next words, the next line). */
  #raiseVoiceSafetyAlert(): void {
    const recorder = this.input.recorder;
    if (this.#alertedLifeSafety || this.#voiceAlerting || this.#voiceAlertTries >= MAX_ALERT_TRIES || !recorder?.raiseSafetyAlert) return;
    this.#voiceAlerting = true;
    this.#voiceAlertTries += 1;
    const at = this.#now() - this.#startedAt;
    void recorder.raiseSafetyAlert(this.#problemText() || null).then((queued) => {
      if (!queued) { this.#log("conductor_alert_failed", { afterMs: at, error: "not_queued", source: "voice_safety" }); return; }
      this.#alerted = true;
      this.#alertedLifeSafety = true;
      this.#log("conductor_alert", { afterMs: at, lifeSafety: true, source: "voice_safety" });
    }, (error: unknown) => {
      this.#log("conductor_alert_failed", { afterMs: at, error: redactError(error), source: "voice_safety" });
    }).finally(() => { this.#voiceAlerting = false; });
  }

  /** The problem the caller gave, triaged by the server: an emergency's alert is queued by that triage. */
  async #triageProblem(recorder: ConductorRecorder, words: string): Promise<void> {
    const triage = await recorder.triage(words);
    if (triage?.emergency) { this.#alerted = true; this.#alertedLifeSafety = this.#alertedLifeSafety || triage.severity === "life_safety"; }
  }

  /** The caller has to go mid-call: the voice says a short goodbye (the safety line first, if it is still owed). */
  #callerLeaving(): void {
    const owedSafety = this.tracker.mode === "emergency" && this.tracker.lifeSafety && !this.tracker.done.has("safety");
    const line = this.tracker.mode === "emergency" ? EMERGENCY_GOODBYE_LINE : GOODBYE_LINE;
    const lead = owedSafety
      ? "the caller has to go. In your very next words, tell them to leave the building now and call 911 or the gas utility from outside, then"
      : "the caller has to go.";
    this.#log("conductor_caller_leaving", { mode: this.tracker.mode });
    this.#lastSteerKey = "leaving";
    void this.#send("steer", { step: "goodbye", why: "caller_leaving" }, () => this.input.messenger.addSystemMessage(this.input.callControlId, voiceAscii(`${OFFICE_PREFIX} ${lead} ${owedSafety ? "say" : "Say"}: "${line}"`), this.#commandId("steer"), { triggerResponse: false }));
    // Their goodbye is the cue: the voice answers it with its own, and the server hangs up after.
    this.#phase = "goodbye";
    this.#goodbyeCueSent = true;
    this.#arm(HANGUP_AFTER_GOODBYE_MS, "after_caller_leaving");
  }

  /** The caller's words would switch the call to the safety plan. */
  #emergencyIn(text: string): boolean {
    const probe = new CallPlanTracker(this.input.config, []);
    probe.onCaller(text);
    return probe.mode === "emergency";
  }

  #onVoice(text: string): void {
    // The voice's words arrive when the caller starts to answer (or a lookup starts): the caller is talking now.
    this.#voiceSpeaking = false;
    if (this.input.pipeline) this.#visitTimeAsked = this.#asksVisit(text);
    if (this.#phase === "intake") this.#voiceSafety(text);
    // Its goodbye on the stream means the caller started to talk: the hang-up waits for their words.
    if (saysGoodbye(text) && this.#closingReached()) return this.#heardGoodbye(HANGUP_AFTER_GOODBYE_ITEM_MS, "after_goodbye_item");
    // Any of its words reaching the stream while the call closes mean the same: nothing is cut off or cued over the
    // caller; their words decide (a goodbye back, or one more thing).
    if (this.#phase === "goodbye") { this.#arm(HANGUP_AFTER_GOODBYE_ITEM_MS, "after_voice_item"); return; }
    if (this.#phase === "closing") { this.#arm(CALLER_ANSWER_MS, "closing"); return; }
    if (this.#loop(text)) return;
    let asked = this.tracker.onAssistant(text);
    // Pipeline calls (voice v8, real call 11): the voice words its own questions, and "Who should I say is calling?"
    // has no "name" in it, so the caller's "This is Sam Carter." was never taken as the answer.
    if (this.input.pipeline && !asked) {
      // Audit B4 / gate (Dec 2): a pipeline call's question is counted by the goal it asks for, whatever words the
      // voice used ("Who should I say is calling?", "Best way to reach you, this number you're on?", "Where's the
      // place we'd be coming out to?").
      for (const [step, pattern] of PIPELINE_GOAL_ASKS) {
        if (pattern.test(text) && this.tracker.plan.some((item) => item.id === step) && !this.tracker.done.has(step)) {
          this.tracker.asked = step;
          asked = step;
          break;
        }
      }
    }
    if (this.#phase === "intake") {
      // Held a moment: a lookup right behind these words means the voice is still talking (see STEER_HOLD_MS).
      this.#dropHeld();
      this.#held = this.#scheduler().set(() => {
        this.#held = null;
        if (this.#phase !== "intake" || this.#toolsInFlight > 0 || this.#voiceSpeaking) return;
        const next = asked ? this.tracker.after(asked) : this.tracker.next();
        if (asked === "recap") void this.#steer(null, "recap", { lead: "if the caller has nothing else" });
        // The area is checked by the server once the caller gives the address; the note goes with its result.
        else if (next?.id !== "area" || !this.input.recorder) void this.#steer(next, "voice");
      }, STEER_HOLD_MS);
    }
    if (this.#phase === "intake") this.#arm(CALLER_ANSWER_MS, "caller_answering");
  }

  /** The voice asks when the visit should be, and this call can still take a time (pipeline calls). */
  #asksVisit(text: string): boolean {
    const times = this.tracker.plan.some((step) => step.id === "times");
    return times && this.tracker.mode === "normal" && !this.tracker.timesBlocked && asksVisitTime(text);
  }

  /** The plan is done (or the call is closing) and the voice may say goodbye. */
  #closingReached(): boolean {
    return this.#phase !== "intake" || this.tracker.callerDone || this.tracker.next() === null;
  }

  #heardGoodbye(ms: number, why: string): void {
    this.#voiceGoodbye = true;
    if (this.#phase === "passive") return;
    this.#phase = "goodbye";
    this.#arm(ms, why);
  }

  /** The caller has nothing else: a step the voice skipped comes first, else the goodbye. */
  #close(): void {
    const missing = this.tracker.next();
    if (missing && missing.kind !== "recap" && this.#nudges < MAX_NUDGES) {
      this.tracker.callerDone = false;
      this.tracker.done.delete("recap");
      void this.#steer(missing, "before_goodbye", { lead: "before you say goodbye" });
      this.#arm(voiceDoneMs(ACK_WORDS + wordCount(missing.question ?? missing.action)), "after_caller");
      return;
    }
    // The caller just spoke, so the voice takes its turn on its own, shaped by the quoted goodbye in the note. The server
    // hangs up once that goodbye should be over. No caller-role goodbye cue: on the Dec 1 lab call it got "Are you still
    // there?" 13 s later. A goodbye back from the caller hangs up sooner; anything new reopens the call.
    this.#phase = "closing";
    void this.#steer(null, "caller_done");
    // #steer checks the phase before its first await, so the note goes; from here the call is in its goodbye.
    this.#phase = "goodbye";
    this.#goodbyeCueSent = true;
    this.#arm(HANGUP_AFTER_CALLER_DONE_MS, "after_caller_done");
  }

  /**
   * The voice said this before. A statement said twice, or a question asked three times, is a loop (Nov 30 gas call:
   * "Do that, and I'll be here." over and over): stop nudging and move the plan on.
   */
  #loop(text: string): boolean {
    const key = lineKey(text);
    if (wordCount(key) < 3) return false;
    const seen = (this.#spoken.get(key) ?? 0) + 1;
    this.#spoken.set(key, seen);
    const question = /\?\s*$/.test(text);
    if (seen < 2 || (question && seen < LOOP_QUESTION_REPEATS)) return false;
    this.#loops += 1;
    // The step the repeated line was stuck on, if it asks or reports one; a filler ("I'll be here") skips nothing.
    const stuck = stepAskedBy(this.tracker.plan, text) ?? stepsReportedBy(this.tracker.plan, text)[0] ?? null;
    this.#log("conductor_loop", { step: stuck ?? "none", loops: this.#loops, emergency: this.tracker.mode === "emergency" });
    if (this.#phase !== "intake") return true;
    if (this.tracker.mode === "emergency" && this.#loops >= 2) {
      // The safety line was said and the owner alerted: the owner calls back. No transfer: it is off server-side.
      this.#loopBlocked = "goodbye";
      this.#phase = "closing";
      this.#lastSteerKey = null;
      void this.#send("steer", { step: "goodbye", why: "loop" }, () => this.input.messenger.addSystemMessage(this.input.callControlId, EMERGENCY_DONE_NOTE, this.#commandId("steer"), { triggerResponse: false }));
      this.#arm(voiceDoneMs(20), "closing");
      return true;
    }
    if (stuck) this.tracker.skip(stuck);
    const next = this.tracker.next();
    this.#loopBlocked = next?.id ?? null;
    void this.#steer(next, "loop", { lead: "do not repeat that. Next" });
    this.#arm(CALLER_ANSWER_MS, "after_loop");
    return true;
  }

  /**
   * The owner's emergency alert from the caller's words: once, and again when an urgent call turns life-safety ("burst
   * pipe", then "now I smell gas"), so the call's record and the owner's alert carry the escalation.
   */
  #alert(words: string): void {
    if (this.#alerted && (this.#alertedLifeSafety || !this.tracker.lifeSafety)) return;
    const recorder = this.input.recorder;
    if (!recorder) return;
    // Life-safety words while an urgent alert is still being queued: they go right after it.
    if (this.#alerting) { if (this.tracker.lifeSafety && !this.#alertQueued) this.#alertQueued = words; return; }
    if (!this.#alertWords || (this.tracker.lifeSafety && !this.#alertedLifeSafety)) this.#alertWords = words;
    this.#alerting = true;
    this.#alertTries += 1;
    const at = this.#now() - this.#startedAt;
    // Counted as sent only once the server queued it (its own triage found the emergency): otherwise it is tried
    // again on the caller's next words.
    void recorder.triage(words).then((result) => {
      if (result?.emergency !== true) { this.#log("conductor_alert_failed", { afterMs: at, error: "not_queued" }); return; }
      this.#alerted = true;
      // Life-safety as the server's own triage found it in these words, never as the call stood meanwhile.
      this.#alertedLifeSafety = this.#alertedLifeSafety || result.severity === "life_safety";
      this.#log("conductor_alert", { afterMs: at, lifeSafety: result.severity === "life_safety" });
    }, (error: unknown) => {
      this.#log("conductor_alert_failed", { afterMs: at, error: redactError(error) });
    }).finally(() => {
      this.#alerting = false;
      const queued = this.#alertQueued;
      this.#alertQueued = null;
      if (queued && !this.#alertedLifeSafety) this.#alert(queued);
    });
  }

  /** Save what the caller just gave for `step`; ask again once when it held nothing usable. */
  async #capture(step: PlanStepId, text: string): Promise<void> {
    const recorder = this.input.recorder;
    // Only steps that hold a field: the times step is the backend's (a booking or a preferred time).
    if (!recorder || !CAPTURED_STEPS.has(step)) return;
    try {
      const callerId = await recorder.callerId();
      const pending = step === "address" ? this.#addressPending : null;
      let answer = answerForStep(step, text, { callerId, pendingAddress: pending });
      // Pipeline calls (voice v5): a business's name, reported speech or the shop's own name is no answer to "your name?".
      if (this.input.pipeline && answer?.callerName && !nameAnswerOk(text, answer.callerName, this.input.pipeline.notCallerNames?.() ?? [])) answer = null;
      if (!answer || answer.callbackDeclined) {
        if (answer?.callbackDeclined) this.tracker.callbackDeclined = true;
        // Nothing to pass on is an answer to "What should I tell the owner?"; any other step is asked once more.
        if (step === "problem") return;
        // Still no city after asking again: the owner confirms the area.
        if (pending && (this.#reasked.has(step) || this.#cityAsks >= MAX_CITY_ASKS)) return this.#areaUnconfirmed();
        if (this.#reasked.has(step) && !answer?.callbackDeclined) return;
        this.#reasked.add(step);
        this.tracker.reopen(step);
        // Still missing the city or zip code: that is what is asked again.
        const again = pending ? this.#cityStep() : this.tracker.plan.find((item) => item.id === step) ?? null;
        await this.#steer(again, "ask_again");
        return;
      }
      const slots: Array<string | null> = [];
      if (answer.extraAnswer) slots[answer.extraAnswer.slot] = answer.extraAnswer.answer;
      await recorder.saveIntake({
        fields: {
          ...(answer.callerName ? { callerName: answer.callerName } : {}),
          ...(answer.callbackNumber ? { callbackNumber: answer.callbackNumber } : {}),
          ...(answer.address ? { address: answer.address } : {}),
          ...(answer.problemDescription ? { problemDescription: answer.problemDescription } : {}),
        },
        ...(answer.extraAnswer ? { extraAnswerSlots: Array.from({ length: answer.extraAnswer.slot + 1 }, (_, index) => slots[index] ?? null) } : {}),
      });
      this.#log("conductor_saved", { step });
      if (answer.problemDescription) await this.#triageProblem(recorder, answer.problemDescription);
      if (answer.address && this.tracker.plan.some((item) => item.id === "area") && this.tracker.mode === "normal") {
        const result = await recorder.checkServiceArea(answer.address);
        if (!result) return;
        if (result.status === "incomplete") {
          // No city or zip code: ask for it, and check again with both. Asked twice already: the owner confirms the area.
          if (this.#cityAsks >= MAX_CITY_ASKS) return this.#areaUnconfirmed();
          this.#addressPending = answer.address;
          this.tracker.reopen("address");
          await this.#steer(this.#cityStep(), "area_incomplete");
          return;
        }
        this.#addressPending = null;
        this.tracker.onToolResult("check_service_area", result);
        await this.#steer(this.tracker.next(), "area_result", { heard: AREA_HEARD[result.status] ?? AREA_HEARD.unconfigured! });
      }
    } catch (error) {
      this.#log("conductor_capture_failed", { step, error: redactError(error) });
    }
  }

  /** The city question, counted. */
  #cityStep(): PlanStep {
    this.#cityAsks += 1;
    return { id: "address", kind: "ask", question: ADDRESS_CITY_QUESTION, action: `ask: "${ADDRESS_CITY_QUESTION}"` };
  }

  /** The address has no city after asking: the owner confirms the area and calls back, and no times are offered. */
  async #areaUnconfirmed(): Promise<void> {
    this.#addressPending = null;
    this.tracker.skip("address");
    this.tracker.skip("area");
    this.tracker.timesBlocked = true;
    this.#log("conductor_area_unconfirmed", {});
    await this.#steer(this.tracker.next(), "area_result", { heard: AREA_HEARD.unconfigured! });
  }

  async #record(what: string, run: (recorder: ConductorRecorder) => Promise<void>): Promise<void> {
    if (!this.input.recorder) return;
    try {
      await run(this.input.recorder);
    } catch (error) {
      this.#log("conductor_capture_failed", { step: what, error: redactError(error) });
    }
  }

  #become(phase: Phase): void {
    if (this.#phase === "ended") return;
    this.#phase = phase;
    if (phase === "passive" || phase === "ended") { this.#clear(); this.#dropHeld(); }
  }

  #dropHeld(): void {
    if (this.#held !== null) this.#scheduler().clear(this.#held);
    this.#held = null;
  }

  /**
   * One OFFICE note for the voice's next turn, as system context. Sent only when the step (or what the office found)
   * changed since the last note, so a stall re-sends nothing but the forced turn.
   */
  async #steer(next: PlanStep | null, why: string, options: { lead?: string; heard?: string } = {}): Promise<void> {
    if (this.#phase !== "intake" && !(this.#phase === "closing" && next === null)) return;
    const special = next?.question === ADDRESS_CITY_QUESTION;
    const step = next && !special && (this.tracker.done.has(next.id) || !this.tracker.plan.some((item) => item.id === next.id)) ? this.tracker.next() : next;
    const shown = step ? this.tracker.stepFor(step) : null;
    // The note's own words are the key: the same words twice (a plan switch that keeps the step) go once.
    const note = voiceAscii(steeringNote(shown, { ...options, emergency: this.tracker.mode === "emergency" }));
    if (note === this.#lastSteerKey) { void this.#applyFacts(); return; }
    this.#lastSteerKey = note;
    await this.#send("steer", { step: shown?.id ?? "goodbye", why }, () => this.input.messenger.addSystemMessage(this.input.callControlId, note, this.#commandId("steer"), { triggerResponse: false }));
    await this.#applyFacts();
  }

  #arm(ms: number, why: string): void {
    this.#clear();
    if (this.#phase === "passive" || this.#phase === "ended") return;
    this.#timer = this.#scheduler().set(() => { this.#timer = null; void this.#fire(why); }, ms);
  }

  #clear(): void {
    if (this.#timer !== null) this.#scheduler().clear(this.#timer);
    this.#timer = null;
  }

  async #fire(why: string): Promise<void> {
    if (this.#phase === "passive" || this.#phase === "ended") return;
    if (this.#toolsInFlight > 0) {
      const waited = this.#now() - this.#toolStartedAt;
      // A lookup is still out: wait for its result, but never longer than TOOL_RESULT_MAX_MS (a lost result).
      if (waited < TOOL_RESULT_MAX_MS) { this.#arm(TOOL_RESULT_MAX_MS - waited, "tool_lost"); return; }
      // Lost: carry on as the timer says (the hang-up, the goodbye cue, or the silence check).
      this.#log("conductor_tool_lost", { phase: this.#phase });
      this.#toolsInFlight = 0;
    }
    if (this.#phase === "goodbye") {
      this.#become("ended");
      await this.#send("hangup", { why, afterMs: this.#now() - this.#startedAt }, () => this.input.messenger.hangUp(this.input.callControlId, this.#commandId("hangup")));
      return;
    }
    // Never over the voice: its end restarts the clock (a turn whose end never came is taken as over).
    if (why === "voice_turn_timeout") this.#voiceSpeaking = false;
    if (this.#voiceSpeaking) return;
    if (this.#phase === "closing") return this.#cueGoodbye(why);
    if (this.#nudges >= MAX_NUDGES) return;
    await this.#applyFacts();
    // The call may have ended, been handed over, or moved on while its record was read.
    const phase = this.#phase as Phase;
    if (phase !== "intake" || this.#toolsInFlight > 0 || this.#timer !== null || this.#voiceSpeaking) return;
    if (this.#silentNudges >= MAX_SILENT_NUDGES) {
      // Silent through the check-ins: the voice says goodbye, the owner calls back.
      this.#phase = "closing";
      this.#lastSteerKey = null;
      await this.#steer(null, "silent", { lead: "the caller has gone quiet" });
      return this.#cueGoodbye(why);
    }
    const step = this.tracker.next();
    // The voice looped on this step: no more forced turns for it, but the silence still counts, so a caller who
    // stays quiet is still said goodbye to by the server, never left to the provider's idle timeout.
    if (this.#loopBlocked !== null && this.#loopBlocked === (step?.id ?? null)) {
      this.#silentNudges += 1;
      this.#arm(voiceDoneMs(ACK_WORDS + 12), "after_loop_wait");
      return;
    }
    await this.#steer(step, why);
    this.#nudges += 1;
    this.#silentNudges += 1;
    this.#forcedPending += 1;
    await this.#send("nudge", { step: step?.id ?? "goodbye", why }, () => this.input.messenger.addCallerNote(this.input.callControlId, FORCE_TURN_LINE, this.#commandId("nudge")));
    if (!step) {
      this.#phase = "closing";
      this.#arm(voiceDoneMs(6), "closing");
      return;
    }
    this.#arm(voiceDoneMs(ACK_WORDS + 5 + wordCount(step.question ?? step.action)), "after_nudge");
  }

  /** The caller-goodbye cue, then the hang-up if the call is still up. */
  async #cueGoodbye(why: string): Promise<void> {
    this.#phase = "goodbye";
    this.#goodbyeCueSent = true;
    this.#nudges += 1;
    await this.#send("nudge", { step: "goodbye", why }, () => this.input.messenger.addCallerNote(this.input.callControlId, CALLER_GOODBYE_CUE, this.#commandId("nudge")));
    if (this.#phase === "goodbye") this.#arm(HANGUP_AFTER_GOODBYE_MS, "after_goodbye_cue");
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

  #scheduler(): Scheduler {
    return this.input.scheduler ?? realScheduler;
  }

  #now(): number {
    return this.#scheduler().clock?.() ?? Date.now();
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
