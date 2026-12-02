import type { BusinessConfig, CallRecord, ToolEvent } from "./models.js";
import { callSteps, normalizeCustomQuestions } from "./call-steps.js";
import { isExplicitHumanRequest } from "./human-request.js";
import { triageEmergency } from "./triage.js";
import { isNonAnswer } from "./intake-extract.js";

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

export type PlanStepId = "safety" | "name" | "callback" | "problem" | "address" | "area" | "question_1" | "question_2" | "question_3" | "times" | "recap";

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

export const NAME_QUESTION = "Can I get your name?";
export const CALLBACK_QUESTION = "Is the number you're calling from the best callback number?";
/** After the caller said the number they are calling from is not the best one. */
export const CALLBACK_NUMBER_QUESTION = "What's the best number to call you back?";
export const ADDRESS_QUESTION = "What's the address where you need the service?";
export const EMERGENCY_ADDRESS_QUESTION = "What's the address where you are?";
/** A caller who asked for a person: what to pass on, when their opening words held no problem. */
export const MESSAGE_QUESTION = "What should I tell the owner it's about?";

/**
 * What kind of answer a step waits for, so the custom voice pipeline can time the end of the caller's turn (tight after
 * a yes or no, relaxed for a name, number, address or time). Derived from the step itself, never from its words.
 */
export type PlanExpects = "yes_no" | "name" | "phone" | "address" | "time" | "free";

export function expectsFor(step: Pick<PlanStep, "id" | "kind" | "question"> | null | undefined): PlanExpects {
  if (!step) return "free";
  if (step.id === "name") return "name";
  if (step.id === "callback") return step.question === CALLBACK_NUMBER_QUESTION ? "phone" : "yes_no";
  if (step.id === "address") return "address";
  if (step.id === "times") return "time";
  return "free";
}

/**
 * What a next-question line waits for: the plan step whose own question the line quotes (any mode's plan, the
 * callback-number and city follow-ups included), so the text and its expects always name the same step. A line that
 * quotes no step's question (a goodbye, a lookup, a safety line) waits for anything: "free".
 */
export function expectsForLine(line: string, config: Pick<BusinessConfig, "callSteps" | "customQuestions">, questions?: readonly string[], extra: readonly PlanStep[] = []): PlanExpects {
  const steps: PlanStep[] = [
    ...buildCallPlan(config, "normal", questions),
    ...buildCallPlan(config, "emergency", questions, { lifeSafety: true }),
    ...buildCallPlan(config, "human", questions),
    { id: "callback", kind: "ask", question: CALLBACK_NUMBER_QUESTION, action: "" },
    ...extra,
  ];
  let best: PlanStep | null = null;
  for (const step of steps) {
    if (step.kind !== "ask" || !step.question || !line.includes(step.question)) continue;
    if (!best || step.question.length > best.question!.length) best = step;
  }
  return expectsFor(best);
}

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
  if (mode === "human") {
    // A message for the owner: who, the number, what it is about (unless the opening words said), then the recap. Never
    // "the caller has nothing else" before they were asked.
    return [
      ask("name", NAME_QUESTION),
      ask("callback", CALLBACK_QUESTION),
      ask("problem", MESSAGE_QUESTION),
      { id: "recap", kind: "recap", action: "say what happens next and why (the owner gets their message now and will call them back), then ask: \"Anything else?\"" },
    ];
  }
  const own = (questions ?? normalizeCustomQuestions(config.customQuestions)).slice(0, 3);
  return [
    ask("name", NAME_QUESTION),
    ask("callback", CALLBACK_QUESTION),
    ...(steps.askAddress ? [ask("address", ADDRESS_QUESTION)] : []),
    ...(steps.checkServiceArea ? [{ id: "area" as const, kind: "check" as const, action: "have the office check the service area for the address the caller gave and tell them the result" }] : []),
    ...own.map((question, index) => ask(`question_${index + 1}` as PlanStepId, question)),
    ...(steps.offerTimes ? [{ id: "times" as const, kind: "check" as const, action: "check the schedule for open times and offer them; if there are none, ask what day and time suits them and say why the owner will call: nothing's open, so the owner will see what can move and call to lock in a time" }] : []),
    { id: "recap", kind: "recap", action: "give a one-sentence recap of what you took down and what happens next (when the owner will call and why), then ask: \"Anything else?\"" },
  ];
}

const STOP_WORDS = new Set("the and you your are for with what have has any can how who did does was were this that there from about our ever".split(" "));
function contentWords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z']{3,}/g) ?? []).filter((word) => !STOP_WORDS.has(word));
}

const ASKS: Partial<Record<PlanStepId, RegExp>> = {
  name: /\bname\b/i,
  callback: /\bcallback\b|call you back at|best (?:phone )?number|number you(?:'re| are) calling|number to reach|reach you at|your (?:phone )?number/i,
  address: /\baddress\b|where (?:are you|is the (?:house|home|property))|what street|what city|zip code/i,
  problem: /\b(?:tell|pass (?:on|along) to|let) the owner\b.{0,30}\babout\b|what(?:'s| is) (?:it|this|the call) (?:about|regarding)|what (?:should|can) i (?:tell|pass)/i,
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

/**
 * The voice asked for one of the caller's details (name, number, address, what to tell the owner) or for anything
 * else: the caller's opening words about their problem are over.
 */
export function asksForDetails(text: string): boolean {
  return [ASKS.name, ASKS.callback, ASKS.address, ASKS.problem, ASKS.recap].some((pattern) => pattern?.test(text));
}

/**
 * The voice told the caller to get out or to call 911 or the gas utility ("please leave the building now and call nine
 * one one"), and not that they need not ("no need to call 911"). On a real call (walk 12) it said so, and that "the
 * owner has been alerted", for words the server's triage had not caught: the server now escalates when it hears this.
 */
export function givesSafetyInstruction(text: string): boolean {
  const pattern = /\b(?:leave|get out of|evacuate|step out of)\s+(?:the|your)\s+(?:house|home|building|apartment|place|property)\b|\bcall\s+(?:9[\s-]?1[\s-]?1|nine[\s-]one[\s-]one)\b|\b(?:call|contact)\s+(?:your|the)\s+gas\s+(?:utility|company)\b/gi;
  for (const match of text.matchAll(pattern)) {
    const before = text.slice(0, match.index ?? 0).split(/[.!?;]/).at(-1) ?? "";
    if (/(?:\b(?:no need|not necessary|never|not)\b|n't)[^,]*$/i.test(before)) continue;
    return true;
  }
  return false;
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

/**
 * The caller is leaving mid-call ("Actually I gotta go, bye.", "I have to run, I'll call back."). Short, and never a
 * question; a caller's "bye" to "Anything else?" is callerIsDone's.
 */
export function callerIsLeaving(text: string): boolean {
  const said = text.trim();
  if (!said || /\?/.test(said) || (said.match(/[A-Za-z0-9']+/g)?.length ?? 0) > 12) return false;
  return /\b(?:good ?bye|bye(?:-bye)?|gotta go|got to go|have to go|need to go|gotta run|got to run|have to run|i(?:'ll| will) call (?:you |y'all )?back|talk (?:to you )?later)\b/i.test(said);
}

/** The voice said goodbye. */
export function saysGoodbye(text: string): boolean {
  return /\bgood ?bye\b|\bbye(?:-bye)?\b|take care\b|have a (?:good|great|nice) (?:day|one|night|evening)/i.test(text);
}

/** What the server already knows about a call from its own record: steps done without the transcript. */
export interface CallFacts {
  fields?: Partial<Pick<CallRecord["fields"], "callerName" | "callbackNumber" | "address" | "extraAnswers" | "humanRequested" | "problemDescription">> | undefined;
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
  /** The caller said the number they are calling from is not the best one: the callback step asks for a number. */
  callbackDeclined = false;
  /**
   * The address is not known to be covered (outside the area, no area set, or no city after asking): no times are
   * offered, the owner confirms the area and calls back. On a real call (walk 12) the voice said "outside our service
   * area" and then offered three times.
   */
  timesBlocked = false;
  readonly #questions: string[];

  constructor(private readonly config: Pick<BusinessConfig, "callSteps" | "customQuestions" | "emergencyKeywords" | "emergencyThreshold">, questions?: readonly string[]) {
    this.#questions = [...(questions ?? normalizeCustomQuestions(config.customQuestions))];
    this.plan = buildCallPlan(config, "normal", this.#questions);
  }

  /** The voice has asked (or the record holds) one of the plan's own steps: the caller's opening words are over. */
  get started(): boolean {
    return this.#furthest >= 0 || this.asked !== null || [...this.done].some((id) => id !== "problem" && id !== "safety");
  }

  /** The voice gave the safety instruction on its own: the call is a life-safety emergency from here. */
  escalate(): void {
    this.switchMode("emergency", true);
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

  /**
   * The caller spoke. A caller question ("how much is it?") does not answer the step asked before it, and neither do
   * words that switched the plan: "I smell gas" said to "What's the address?" leaves the address to ask again, after
   * the safety line (the step stays open; the conductor asks it).
   */
  onCaller(text: string): void {
    const said = text.trim();
    if (!said) return;
    const before = `${this.mode}:${this.lifeSafety}`;
    const decision = triageEmergency(said, this.config);
    if (decision.emergency) this.switchMode("emergency", decision.severity === "life_safety");
    else if (this.mode === "normal" && isExplicitHumanRequest(said)) this.switchMode("human");
    if (`${this.mode}:${this.lifeSafety}` !== before) { this.asked = null; return; }
    if (!this.asked) return;
    // "Hello?", "Are you there?", a filler: the line is still open, nothing was answered.
    if (isNonAnswer(said)) return;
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
    if (tool === "check_service_area") {
      this.done.add("area");
      this.#reach("area");
      if (body.status === "covered") this.timesBlocked = false;
      else if (body.status === "outside" || body.status === "unconfigured") this.timesBlocked = true;
    }
    // Never over a question the caller is still answering (a lookup can finish while they talk: Nov 30 lab call).
    if (tool === "check_availability" && body.status !== "invalid_window" && !this.timesBlocked && this.plan.some((step) => step.id === "times") && !this.done.has("times") && (this.asked === null || this.asked === "times")) this.asked = "times";
    if (tool === "book_slot") this.done.add("times");
    if ((tool === "triage_call" || tool === "save_intake") && body.emergency === true) this.switchMode("emergency", body.severity === "life_safety");
    if (tool === "request_human" && this.mode === "normal") this.switchMode("human");
  }

  /**
   * Take a step as done without its answer: the loop guard moves the plan on when the voice repeats itself, and a
   * step whose answer could not be read is not asked forever.
   */
  skip(id: PlanStepId): void {
    if (!this.plan.some((step) => step.id === id)) return;
    this.done.add(id);
    this.#reach(id);
    if (this.asked === id) this.asked = null;
  }

  /** Ask `id` again: its answer held nothing the server could save. */
  reopen(id: PlanStepId): void {
    this.done.delete(id);
  }

  /** The step as the voice should ask it now (the callback step asks for a number once the caller said no). */
  stepFor(step: PlanStep): PlanStep {
    return step.id === "callback" && this.callbackDeclined ? { ...step, question: CALLBACK_NUMBER_QUESTION, action: `ask: "${CALLBACK_NUMBER_QUESTION}"` } : step;
  }

  /** What the server's own record says is done. */
  applyFacts(facts: CallFacts): void {
    if (facts.emergency) this.switchMode("emergency", facts.lifeSafety === true);
    if (facts.fields?.humanRequested && this.mode === "normal") this.switchMode("human");
    const fields = facts.fields ?? {};
    if (fields.callerName?.trim()) this.done.add("name");
    if (fields.callbackNumber?.trim()) this.done.add("callback");
    if (fields.address?.trim()) this.done.add("address");
    if (fields.problemDescription?.trim()) this.done.add("problem");
    const answered = new Set((fields.extraAnswers ?? []).map((item) => item.question));
    this.#questions.forEach((question, index) => { if (answered.has(question)) this.done.add(`question_${index + 1}` as PlanStepId); });
    let coverage: unknown = null;
    for (const event of facts.toolEvents ?? []) {
      // An address was checked: it was given, and the area step is done (unless it lacked a city or zip code).
      if (event.tool === "coverage.check" && event.metadata?.status !== "incomplete") { this.done.add("area"); this.done.add("address"); }
      if (event.tool === "coverage.check" && event.result === "success") coverage = event.metadata?.status;
      // Checked, and not waiting on the caller's pick: the times step is behind us.
      if (event.tool === "calendar.availability" && this.asked !== "times") this.done.add("times");
      if (event.tool === "tool.failed" && event.metadata?.tool === "check_service_area") this.done.add("area");
      if (event.tool === "tool.failed" && event.metadata?.tool === "check_availability") this.done.add("times");
    }
    if (facts.booked) this.done.add("times");
    // The latest check decides: a corrected address that is covered gets its times again.
    if (coverage === "covered") this.timesBlocked = false;
    else if (coverage === "outside" || coverage === "unconfigured") this.timesBlocked = true;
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
    const open = (step: PlanStep) => !this.done.has(step.id) && step.id !== this.asked && step.id !== skip && !(step.id === "times" && this.timesBlocked);
    const work = (step: PlanStep) => open(step) && step.kind !== "recap";
    return this.plan.slice(index + 1).find(work) ?? this.plan.slice(0, index + 1).find(work) ?? this.plan.find(open) ?? null;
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
 * The plan's next step for a tool's answer (save_intake, triage_call, check_service_area, an approved answer, a
 * failure), from the server's own record of the call: the same plan and the same tracker the call's conductor steers
 * by, so the tool and the conductor never name two different next questions (on the Nov 30 lab calls the tool said
 * "address" while the conductor said "callback number", and the voice followed the tool). In an emergency the safety
 * words ride on the tool's own instruction, so the next step is the name, the number and where they are.
 */
export function nextStepFromFacts(config: Pick<BusinessConfig, "callSteps" | "customQuestions" | "emergencyKeywords" | "emergencyThreshold">, questions: readonly string[], facts: CallFacts): PlanStep | null {
  const tracker = new CallPlanTracker(config, questions);
  tracker.applyFacts(facts);
  tracker.done.add("safety");
  return tracker.next();
}

/** Lines the server adds to a live call for the voice to act on start with this (the voice's prompt says so). */
export const OFFICE_PREFIX = "OFFICE:";

/** An emergency call with everything taken, or one the voice looped on: the owner calls back, the voice says goodbye. */
/**
 * The goodbye, quoted. A quoted line is what the voice says word for word (every step question on the Nov 30 lab calls
 * came out as quoted); "say a short goodbye" got "Alright, sounds good." and no goodbye.
 */
export const GOODBYE_LINE = "Thanks for calling. The owner will call you back soon. Bye!";
export const EMERGENCY_GOODBYE_LINE = "The owner has been alerted and will call you right back. Stay safe. Bye!";
export const EMERGENCY_DONE_NOTE = `${OFFICE_PREFIX} the owner has been alerted. Say: "${EMERGENCY_GOODBYE_LINE}"`;

/**
 * The plan note: system context for the voice's next turn, never a turn of its own (and never in the caller's role:
 * dressed as the caller, notes were answered like a caller, "Okay, I'll be here."). One step only: a note naming two
 * steps let the voice skip one. `lead` says why ("before you say goodbye"); `heard` is what the office found for
 * the step just answered (the service-area check), for the voice to pass on first.
 */
export function steeringNote(next: PlanStep | null, options: { lead?: string; heard?: string; emergency?: boolean } = {}): string {
  const heard = options.heard ? `${options.heard} Tell the caller that, then ` : "";
  // An emergency's plan is done: no "nothing else" the caller never said, only that the owner is calling back.
  if (!next && options.emergency && !options.lead && !options.heard) return EMERGENCY_DONE_NOTE;
  if (!next) {
    if (options.lead) return `${OFFICE_PREFIX} ${options.lead}, say: "${GOODBYE_LINE}"`;
    return `${OFFICE_PREFIX} ${options.heard ? `${options.heard} Tell the caller that. ` : ""}The caller has nothing else. Say: "${GOODBYE_LINE}"`;
  }
  if (next.kind === "say") return `${OFFICE_PREFIX} in your very next words, ${next.action}, and say the owner has been alerted.`;
  const what = next.kind === "ask" ? `ask the caller: "${next.question}"` : next.action;
  if (heard) return `${OFFICE_PREFIX} ${heard}${what}.`;
  return `${OFFICE_PREFIX} ${options.lead ? `${options.lead}, ` : "next, "}${what}${next.kind === "ask" ? "" : "."}`;
}

/**
 * Old notes went in the caller's role with this prefix (they were answered as caller speech). None are sent now;
 * transcripts of calls from before still leave them out.
 */
export const SERVER_NOTE_PREFIX = "[Otto system note";

/**
 * The one caller-role line the server sends to make the voice take a turn (a system message starts none on this
 * voice). Its prompt says what "Hello?" means: ask the question you need answered now, which the OFFICE note sent
 * just before names. A real caller's "Hello?" means the same, so neither is ever an answer to a step.
 */
export const FORCE_TURN_LINE = "Hello?";

/**
 * The closing cue. Asked to "say exactly" a goodbye, the voice answered "Sounds good, I'll be here." on lab calls; a
 * caller's goodbye it answers with one in its own words. So once the plan is done, the server adds this line in the
 * caller's role, then hangs up itself.
 */
export const CALLER_GOODBYE_CUE = "Okay, that's everything. Goodbye.";

/**
 * True for a line the server added to the call (the forced-turn "Hello?", the goodbye cue, an old system note), never
 * something to keep in the transcript, the owner's summary or the caller's words. A caller's own bare "Hello?" goes
 * too: it carries nothing.
 */
export function isServerNote(text: string | null | undefined): boolean {
  if (typeof text !== "string") return false;
  const said = text.trim();
  return said.startsWith(SERVER_NOTE_PREFIX) || said.startsWith("[Note from the system") || said === CALLER_GOODBYE_CUE || said === FORCE_TURN_LINE;
}
