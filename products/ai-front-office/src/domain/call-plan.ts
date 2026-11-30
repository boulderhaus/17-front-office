import type { BusinessConfig, CallRecord, ToolEvent } from "./models.js";
import { callSteps, normalizeCustomQuestions } from "./call-steps.js";
import { isExplicitHumanRequest } from "./human-request.js";
import { triageEmergency } from "./triage.js";

/**
 * The call's step plan, owned by the server. A speech-to-speech voice (Telnyx NemotronLabs VoiceChat) reads a long
 * script once and then drifts: on a real walk call (Nov 30) it said "Got it, thanks." after the caller's name and
 * never spoke again. So the server keeps the ordered list of what this shop's call must do, learns each turn from
 * Telnyx's conversation event stream, and tells the voice what comes next (application/call-conductor.ts).
 *
 * The plan follows the owner's switches ("What Otto does on a call") and questions ("Ask every caller"), in the
 * order the instructions already give: name, callback number, address, area check, the owner's questions, open
 * times, recap, goodbye. The problem comes first and is the caller's opening turn. Prices and answers are not steps:
 * they happen when the caller asks. An emergency or a request for a person replaces the plan with a shorter one; the
 * SAFETY rules in the instructions are never weakened by anything said here.
 */

export type PlanStepId = "safety" | "name" | "callback" | "address" | "area" | "question_1" | "question_2" | "question_3" | "times" | "recap";

export interface PlanStep {
  id: PlanStepId;
  /** ask: a question the caller answers. check: a lookup the voice runs. recap: the recap and "Anything else?". */
  kind: "ask" | "check" | "recap" | "say";
  /** For ask steps: the words to ask, as the voice should say them (the owner's own wording for their questions). */
  question?: string;
  /** What the voice is told to do for this step, lower-case, to follow "Now " or "once the caller answers, ". */
  action: string;
}

export type PlanMode = "normal" | "emergency" | "human";

/** The fixed closing line the server asks for when a call is done. */
export const CLOSING_LINE = "Thanks for calling. The owner will be in touch. Goodbye.";
/** In an emergency: the owner was alerted; nothing about a time. */
export const EMERGENCY_CLOSING_LINE = "The owner has been alerted and will call you back as soon as possible. Please stay safe. Goodbye.";
/** After the caller stayed silent through two check-ins. */
export const IDLE_CLOSING_LINE = "I'll let you go. The owner will call you back. Goodbye.";

export const NAME_QUESTION = "Can I get your name?";
export const CALLBACK_QUESTION = "Is the number you're calling from the best callback number?";
export const ADDRESS_QUESTION = "What's the address where you need the service?";
export const EMERGENCY_ADDRESS_QUESTION = "What's the address where you are?";

/** The plan for this shop's call, in order. */
export function buildCallPlan(config: Pick<BusinessConfig, "callSteps" | "customQuestions">, mode: PlanMode = "normal", questions?: readonly string[], options: { lifeSafety?: boolean } = {}): PlanStep[] {
  const steps = callSteps(config);
  const ask = (id: PlanStepId, question: string): PlanStep => ({ id, kind: "ask", question, action: `ask: "${question}"` });
  if (mode === "emergency") {
    // The leave-and-call-911 line only for a life-safety report (gas, smoke, carbon monoxide, fire); an urgent
    // repair ("no heat" on a shop's own list) alerts the owner but needs no evacuation.
    return [
      ...(options.lifeSafety ? [{ id: "safety" as const, kind: "say" as const, action: "tell the caller to leave the building now and call 911 or the gas utility from outside" }] : []),
      ask("name", NAME_QUESTION),
      ask("callback", CALLBACK_QUESTION),
      ask("address", EMERGENCY_ADDRESS_QUESTION),
    ];
  }
  if (mode === "human") return [ask("name", NAME_QUESTION), ask("callback", CALLBACK_QUESTION)];
  const own = (questions ?? normalizeCustomQuestions(config.customQuestions)).slice(0, 3);
  return [
    ask("name", NAME_QUESTION),
    ask("callback", CALLBACK_QUESTION),
    ...(steps.askAddress ? [ask("address", ADDRESS_QUESTION)] : []),
    ...(steps.checkServiceArea ? [{ id: "area" as const, kind: "check" as const, action: "check the service area for the address the caller gave and tell them the result" }] : []),
    ...own.map((question, index) => ask(`question_${index + 1}` as PlanStepId, question)),
    ...(steps.offerTimes ? [{ id: "times" as const, kind: "check" as const, action: "check the schedule for open times and offer them; if there are none, ask what day and time suits them and say the owner will confirm" }] : []),
    { id: "recap", kind: "recap", action: "give a one-sentence recap of what you took down, then ask: \"Anything else?\"" },
  ];
}

const STOP_WORDS = new Set("the and you your are for with what have has any can how who did does was were this that there from about our ever".split(" "));
function contentWords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z']{3,}/g) ?? []).filter((word) => !STOP_WORDS.has(word));
}

const ASKS: Partial<Record<PlanStepId, RegExp>> = {
  name: /\bname\b/i,
  callback: /\bcallback\b|call you back at|best (?:phone )?number|number you(?:'re| are) calling|number to reach|reach you at|your (?:phone )?number/i,
  address: /\baddress\b|where (?:are you|is the (?:house|home|property))|what street/i,
  recap: /anything else/i,
};
/** Words that show the voice reported a lookup's result to the caller. */
const REPORTS: Partial<Record<PlanStepId, RegExp>> = {
  area: /service area|in our area|we cover|we do cover|outside (?:of )?(?:our|the) area|confirm (?:the )?coverage/i,
  times: /\b(?:open (?:times?|slots?)|available (?:times?|slots?)|calendar|schedule|what day|day and time|time works|times? (?:that )?work)/i,
  safety: /\b911\b|nine one one|gas (?:company|utility)|leave (?:the )?(?:house|home|building)|get out/i,
};

/** The plan step an assistant turn asks, or null. When it asks several, the last in the plan wins (a recap ends with "Anything else?"). */
export function stepAskedBy(plan: readonly PlanStep[], text: string): PlanStepId | null {
  const words = new Set(contentWords(text));
  let found: PlanStepId | null = null;
  for (const step of plan) {
    if (step.kind !== "ask" && step.kind !== "recap") continue;
    const pattern = ASKS[step.id];
    if (pattern) {
      if (pattern.test(text)) found = step.id;
      continue;
    }
    // The owner's own question: most of its content words in the turn ("Do you have pets?" in "One quick question: do you have pets?").
    const wanted = contentWords(step.question ?? "");
    if (wanted.length > 0 && wanted.filter((word) => words.has(word)).length >= Math.max(1, Math.ceil(wanted.length * 0.6))) found = step.id;
  }
  return found;
}

/** Plan steps an assistant turn carried out by saying them (a lookup's result, the safety line). */
export function stepsReportedBy(plan: readonly PlanStep[], text: string): PlanStepId[] {
  return plan.filter((step) => step.kind !== "ask" && step.kind !== "recap" && REPORTS[step.id]?.test(text)).map((step) => step.id);
}

/** A caller's answer to "Anything else?" that closes the call. */
export function callerIsDone(text: string): boolean {
  const said = text.toLowerCase();
  if (/\b(?:yes|yeah|actually|also|one more|question|how much|what about)\b/.test(said) && !/\b(?:no|nope)\b/.test(said)) return false;
  return /\b(?:no|nope|nah|that's (?:all|it)|that is (?:all|it)|nothing(?: else)?|i'm (?:good|all set)|all set|i'm done|bye|goodbye)\b/.test(said);
}

/** The voice said goodbye. */
export function saysGoodbye(text: string): boolean {
  return /\bgood ?bye\b|\bbye(?:-bye)?\b|take care\b|have a (?:good|great|nice) (?:day|one|night|evening)/i.test(text);
}

/** What the server already knows about a call from its own record: steps done without the transcript. */
export interface CallFacts {
  fields?: Partial<Pick<CallRecord["fields"], "callerName" | "callbackNumber" | "address" | "extraAnswers" | "humanRequested">> | undefined;
  toolEvents?: ReadonlyArray<Pick<ToolEvent, "tool" | "result" | "metadata">> | undefined;
  emergency?: boolean | undefined;
  /** The emergency is a life-safety one (gas, smoke, carbon monoxide, fire). */
  lifeSafety?: boolean | undefined;
  booked?: boolean | undefined;
}

/**
 * The plan and how far a call has come. Steps are done from the transcript (an asked step that the caller then
 * answered, a lookup the voice reported) or from the server's own record of the call (fields saved, tools run).
 * Pure: the conductor feeds it, and asks it what comes next.
 */
export class CallPlanTracker {
  mode: PlanMode = "normal";
  /** In an emergency: a life-safety one (the plan starts with the leave-and-call-911 line). */
  lifeSafety = false;
  plan: PlanStep[];
  readonly done = new Set<PlanStepId>();
  /** The step the voice asked last and the caller has not yet answered. */
  asked: PlanStepId | null = null;
  /** The caller answered "Anything else?" with nothing more. */
  callerDone = false;
  readonly #questions: string[];

  constructor(private readonly config: Pick<BusinessConfig, "callSteps" | "customQuestions" | "emergencyKeywords" | "emergencyThreshold">, questions?: readonly string[]) {
    this.#questions = [...(questions ?? normalizeCustomQuestions(config.customQuestions))];
    this.plan = buildCallPlan(config, "normal", this.#questions);
  }

  /** The voice spoke. Returns the step it asked, if any. */
  onAssistant(text: string): PlanStepId | null {
    for (const id of stepsReportedBy(this.plan, text)) { this.done.add(id); this.#reach(id); }
    const asked = stepAskedBy(this.plan, text);
    if (asked) { this.asked = asked; this.#reach(asked); }
    return asked;
  }

  /** How far into the plan the voice has got: a step it skipped is asked later, before the recap, not right away. */
  #furthest = -1;
  #reach(id: PlanStepId): void {
    const index = this.plan.findIndex((step) => step.id === id);
    if (index > this.#furthest && this.plan[index]?.kind !== "recap") this.#furthest = index;
  }

  /** The caller spoke. A caller question ("how much is it?") does not answer the step asked before it. */
  onCaller(text: string): void {
    const said = text.trim();
    if (!said) return;
    const decision = triageEmergency(said, this.config);
    if (decision.emergency) this.switchMode("emergency", decision.severity === "life_safety");
    else if (this.mode === "normal" && isExplicitHumanRequest(said)) this.switchMode("human");
    if (!this.asked) return;
    if (this.asked === "recap") {
      // "Anything else?" answered with more (a question, a new detail): the recap comes round again after it.
      this.callerDone = callerIsDone(said);
      if (this.callerDone) this.done.add("recap");
      this.asked = null;
      return;
    }
    if (/\?\s*$/.test(said) && said.split(/\s+/).length > 2) return;
    this.done.add(this.asked);
    this.#reach(this.asked);
    this.asked = null;
  }

  /**
   * A lookup's result came back (the delegation backend ran the tool). Open times are offered with the result, so
   * that step then waits for the caller's pick like a question.
   */
  onToolResult(tool: string, body: Record<string, unknown>): void {
    if (tool === "check_service_area") { this.done.add("area"); this.#reach("area"); }
    if (tool === "check_availability" && body.status !== "invalid_window" && this.plan.some((step) => step.id === "times") && !this.done.has("times")) this.asked = "times";
    if (tool === "book_slot") this.done.add("times");
    if ((tool === "triage_call" || tool === "save_intake") && body.emergency === true) this.switchMode("emergency", body.severity === "life_safety");
    if (tool === "request_human" && this.mode === "normal") this.switchMode("human");
  }

  /** What the server's own record says is done. */
  applyFacts(facts: CallFacts): void {
    if (facts.emergency) this.switchMode("emergency", facts.lifeSafety === true);
    if (facts.fields?.humanRequested && this.mode === "normal") this.switchMode("human");
    const fields = facts.fields ?? {};
    if (fields.callerName?.trim()) this.done.add("name");
    if (fields.callbackNumber?.trim()) this.done.add("callback");
    if (fields.address?.trim()) this.done.add("address");
    const answered = new Set((fields.extraAnswers ?? []).map((item) => item.question));
    this.#questions.forEach((question, index) => { if (answered.has(question)) this.done.add(`question_${index + 1}` as PlanStepId); });
    for (const event of facts.toolEvents ?? []) {
      if (event.tool === "coverage.check") this.done.add("area");
      // Checked, and not waiting on the caller's pick: the times step is behind us.
      if (event.tool === "calendar.availability" && this.asked !== "times") this.done.add("times");
      if (event.tool === "tool.failed" && event.metadata?.tool === "check_service_area") this.done.add("area");
      if (event.tool === "tool.failed" && event.metadata?.tool === "check_availability") this.done.add("times");
    }
    if (facts.booked) this.done.add("times");
  }

  /** The first step not yet done, or null when only the goodbye is left. */
  next(): PlanStep | null {
    return this.#from(this.#furthest);
  }

  /** The step to do once the caller answers `asked`, or null. */
  after(asked: PlanStepId): PlanStep | null {
    return this.#from(Math.max(this.#furthest, this.plan.findIndex((step) => step.id === asked)));
  }

  /**
   * The first step not done after `index`; then one the voice skipped on the way (asked before the recap, so the
   * call keeps moving instead of going back); then the recap.
   */
  /** The step after `step` (taken as done), for a note that looks two steps ahead. */
  peekAfter(step: PlanStep): PlanStep | null {
    return this.#from(Math.max(this.#furthest, this.plan.findIndex((item) => item.id === step.id)), step.id);
  }

  #from(index: number, skip?: PlanStepId): PlanStep | null {
    // The step the caller is answering now is never "next".
    const open = (step: PlanStep) => !this.done.has(step.id) && step.id !== this.asked && step.id !== skip;
    const work = (step: PlanStep) => open(step) && step.kind !== "recap";
    return this.plan.slice(index + 1).find(work) ?? this.plan.slice(0, index + 1).find(work) ?? this.plan.find(open) ?? null;
  }

  closingLine(): string {
    return this.mode === "emergency" ? EMERGENCY_CLOSING_LINE : CLOSING_LINE;
  }

  private switchMode(mode: PlanMode, lifeSafety = false): void {
    // An emergency only ever escalates: urgent can become life-safety, never the other way, and never back to normal.
    if (this.mode === "emergency" && (mode !== "emergency" || this.lifeSafety || !lifeSafety)) return;
    if (this.mode === mode && mode !== "emergency") return;
    this.mode = mode;
    if (mode === "emergency") this.lifeSafety = lifeSafety;
    const done = new Set(this.done);
    this.plan = buildCallPlan(this.config, mode, this.#questions, { lifeSafety: this.lifeSafety });
    // Name, number and address carry over; the rest of the normal plan no longer applies.
    this.done.clear();
    for (const id of done) if (this.plan.some((step) => step.id === id)) this.done.add(id);
    if (this.asked && !this.plan.some((step) => step.id === this.asked)) this.asked = null;
    if (mode === "emergency") this.callerDone = false;
    this.#furthest = -1;
  }
}

/**
 * The plan note added while the caller answers (or while a lookup's result is on its way): context for the voice's
 * next turn, never a turn of its own. `when` says which turn it is for.
 */
export function steeringNote(next: PlanStep | null, closing: string, when: "after_answer" | "after_result" = "after_answer", then?: PlanStep | null): string {
  if (!next) return `Plan note: when the caller says they have nothing else, your whole reply must be exactly: "${closing}"`;
  if (next.kind === "say") return `Plan note: in your very next words, ${next.action}.`;
  const lead = when === "after_result" ? "right after you give the caller this result" : "once the caller answers";
  // A short answer ("Sam Carter.") gives a note little time to land before the voice's next turn, so each note also
  // names the step after: the voice already has it when its turn comes.
  const after = then && then.kind !== "recap" && then.kind !== "say" ? ` When they have answered that, ${then.action}.` : "";
  return `Plan note: ${lead}, ${next.action}.${after} Do that before anything else, unless the caller asks something or reports danger.`;
}

/**
 * Words the server adds to a live call as if the caller said them, the only way that starts a turn on this voice
 * (a system message with trigger_response does not). They carry this prefix so the transcript, the owner's summary
 * and the safety triage leave them out (adapters/telnyx.ts), and they never contain a safety keyword.
 */
export const SERVER_NOTE_PREFIX = "[Otto system note";

export function serverNote(content: string): string {
  return `${SERVER_NOTE_PREFIX}, not the caller: ${content}]`;
}

/**
 * The closing cue. Asked to "say exactly" a goodbye, the voice answered "Sounds good, I'll be here." on lab calls;
 * a caller's goodbye it answers with one. So once the caller has said they have nothing else (or stayed silent
 * through two check-ins), the server adds this line in the caller's role. Like a serverNote it is left out of the
 * transcript and the caller's words.
 */
export const CALLER_GOODBYE_CUE = "Okay, that's everything. Goodbye.";

/** True for a message the server added to the call (serverNote, the goodbye cue), never something the caller said. */
export function isServerNote(text: string | null | undefined): boolean {
  return typeof text === "string" && (text.trimStart().startsWith(SERVER_NOTE_PREFIX) || text.trim() === CALLER_GOODBYE_CUE);
}

/** The caller has been quiet for a while: whatever the voice said last, this gets the call moving again. */
export function stallNote(step: PlanStep | null, closing: string): string {
  if (!step) return `the caller is waiting. If you have not said goodbye, say exactly: "${closing}"`;
  if (step.kind === "ask") return `the caller is waiting. If you just asked them something, say "Are you still there?" and ask it again. Otherwise ask now: "${step.question}"`;
  return `the caller is waiting. Now ${step.action}.`;
}

export function closingNote(line: string): string {
  return `the call is done. Say exactly: "${line}"`;
}
