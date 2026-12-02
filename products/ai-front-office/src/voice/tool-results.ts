/**
 * What a voice tool route answers when it cannot do its job. The voice lab (research/voice-lab) saw
 * the model call check_availability 60+ times in a row, and invent slots, when a tool result was
 * unreadable. So every failure is a short, plain-English result the model can act on, and each tool
 * has a per-call budget after which it gets a fixed "stop, take a message" result.
 */
import type { ToolStepKey } from "../domain/call-steps.js";
import { callbackLine, callbackLines, type CallbackReason } from "./owner-words.js";

export type VoiceToolName =
  | "save_intake"
  | "get_approved_answer"
  | "check_service_area"
  | "check_availability"
  | "triage_call"
  | "book_slot"
  | "request_human"
  | "mark_spam_call";

/** Route path under /tools/ to the tool name the assistant knows. */
export const TOOL_ROUTES: Readonly<Record<string, VoiceToolName>> = {
  "save-intake": "save_intake",
  "approved-answer": "get_approved_answer",
  "check-service-area": "check_service_area",
  "check-availability": "check_availability",
  triage: "triage_call",
  book: "book_slot",
  "request-human": "request_human",
  "mark-spam": "mark_spam_call",
};

/**
 * Calls allowed per tool per phone call. The prompt says "never more than twice"; save_intake must run
 * on each detail change, and get_approved_answer once per topic, so they get more room. Anything past
 * the budget is a loop.
 */
export const TOOL_CALL_LIMITS: Readonly<Record<VoiceToolName, number>> = {
  save_intake: 8,
  get_approved_answer: 4,
  check_service_area: 2,
  check_availability: 2,
  triage_call: 2,
  book_slot: 2,
  request_human: 2,
  mark_spam_call: 2,
};

/** Answer before the provider's 5 s webhook timeout so the model never gets an empty result. */
export const TOOL_DEADLINE_MS = 4_000;

export interface ToolFailure {
  ok: false;
  /** switched_off: the shop turned this step off in "What Otto does on a call"; not a failure of the tool. */
  status: "unavailable" | "limit_reached" | "switched_off";
  /** One short line the assistant can say to the caller. */
  say: string;
  /** What the assistant does next. */
  instruction: string;
}

/**
 * The Telnyx assistant's (and speech-to-speech voice's) say lines, exactly as before voice v2/v3 except that no
 * pronoun follows "the owner" (old-stack-main.json pins them). The pipeline voice's lines are in owner-words.ts.
 */
const LEGACY_FAILURE_SAY: Readonly<Record<VoiceToolName, string>> = {
  check_availability: "I can't see the calendar right now; the owner will confirm a time with you.",
  book_slot: "I can't lock that time in right now; the owner will confirm it with you.",
  check_service_area: "I'll have the owner confirm you're in our area.",
  get_approved_answer: "I don't have that answer handy; the owner will get back to you on it.",
  triage_call: "Okay, let me get a few details for the owner.",
  request_human: "I'll pass this to the owner for a call back.",
  mark_spam_call: "Sorry about that. How can we help today?",
  save_intake: "Got it.",
};
const LEGACY_LIMIT_SAY = "Let me have the owner follow up on that; the owner will get back to you.";
const LEGACY_LIMIT_INSTRUCTION = (tool: VoiceToolName) =>
  `Do not call ${tool} again on this call. Never invent times, prices or answers. Take a message: save the intake, tell the caller the owner will follow up, and wrap up.`;
const LEGACY_SWITCHED_OFF_SAY: Readonly<Record<ToolStepKey, string>> = {
  screenSalesCalls: "Sorry about that. How can I help?",
  checkServiceArea: "Okay.",
  offerTimes: "The owner will call you back to set up a time.",
  quotePrices: "The owner will go over pricing on the call back.",
  answerQuestions: "The owner will answer that on the call back.",
};

/** Each tool's failure answer. A line that promises a callback says why first (owner-words.ts). */
function fallback(tool: VoiceToolName, owner: string | null | undefined): { say: string; instruction: string } {
  switch (tool) {
    case "check_availability":
      return {
        say: callbackLine("calendar_down", owner),
        instruction: "Do not call check_availability again. Never invent or suggest a time. Save the caller's preferred time with save_intake and continue the intake.",
      };
    case "book_slot":
      return {
        say: callbackLine("booking_failed", owner),
        instruction: "Do not call book_slot again and never say the job is booked. Save the preferred time with save_intake and continue.",
      };
    case "check_service_area":
      return { say: callbackLine("area_unconfirmed", owner), instruction: "Do not call check_service_area again. Do not promise coverage or book; continue the intake." };
    case "get_approved_answer":
      return { say: callbackLine("no_answer", owner), instruction: "Do not quote a price or policy. Note the question with save_intake and continue." };
    case "triage_call":
      return {
        say: "Okay, let me get a few details down.",
        instruction: "Triage is unavailable. Follow the SAFETY rules yourself: for gas, carbon monoxide, smoke, fire or danger, tell the caller to leave and call 911 or the gas utility. Otherwise continue the intake.",
      };
    case "request_human":
      return { say: callbackLine("handoff", owner), instruction: "Do not call request_human again and do not transfer. Save the intake with human_requested=true and continue." };
    case "mark_spam_call":
      return { say: "Sorry about that. How can we help today?", instruction: "The call was not marked as spam. Do not hang up; continue the normal intake." };
    case "save_intake":
      return { say: "Got it.", instruction: "Saving failed; do not retry save_intake right now. Keep going and finish the call normally." };
  }
}

/**
 * Voice v5: the pipeline's talking model has no save_intake (the server takes its notes from the caller's own words), so
 * its instructions never ask for one. The other voices keep theirs word for word.
 */
const PIPELINE_FAILURE_INSTRUCTION: Partial<Record<VoiceToolName, string>> = {
  check_availability: "Do not call check_availability again. Never invent or suggest a time. Ask when suits them (the office notes it) and continue.",
  book_slot: "Do not call book_slot again and never say the job is booked. The office notes the time they wanted; continue.",
  get_approved_answer: "Do not quote a price or policy. The office passes the question on; continue.",
  request_human: "Do not call request_human again and do not transfer. The office passes on that they asked for a person; continue.",
};
const PIPELINE_OFF_INSTRUCTION: Partial<Record<ToolStepKey, string>> = {
  screenSalesCalls: "This shop takes a message from every caller. The call was not marked as spam: do not call mark_spam_call again, and do not hang up on a live person. Take a name, a number and a short message (the office notes it).",
  offerTimes: "This shop does not book over the phone. Do not call check_availability or book_slot again, and never offer, suggest or confirm a time. The office notes what they said; continue.",
  quotePrices: "This shop does not quote prices over the phone. Never quote or estimate a price and do not ask get_approved_answer for one again. The office passes the question on; continue.",
  answerQuestions: "This shop takes a message for questions like this. Do not answer it and do not ask get_approved_answer for an answer again. The office passes the question on; continue.",
};

/** The failure answer's reason, for its spoken variants (pipeline voice). */
const FALLBACK_REASON: Partial<Record<VoiceToolName, CallbackReason>> = {
  check_availability: "calendar_down",
  book_slot: "booking_failed",
  check_service_area: "area_unconfirmed",
  get_approved_answer: "no_answer",
  request_human: "handoff",
};

/**
 * The speech-to-speech voice ends its turn on a bare acknowledgement (Nov 30: "Got it." and then silence), so its
 * save line says a little more; the plan's next question follows it (withNextQuestion). The standard voice keeps its own.
 */
const S2S_SAVED_SAY = "Got it, I've noted that.";

/**
 * Which voice the answer is for: the speech-to-speech voice's lines never stop on a bare acknowledgement. `owner` is
 * the owner's spoken first name (owner-words.ts spokenOwnerName), null or absent for "the owner".
 */
export interface ToolVoice {
  speechToSpeech?: boolean;
  owner?: string | null;
  /** A custom voice pipeline call: its own wording (owner's name, a reason). Others get the legacy lines. */
  pipeline?: boolean;
}

/** The result for any failed tool request. */
export function toolFailure(tool: VoiceToolName, voice: ToolVoice = {}): ToolFailure {
  const base = fallback(tool, voice.owner);
  const say = voice.pipeline ? base.say : LEGACY_FAILURE_SAY[tool];
  const instruction = voice.pipeline ? PIPELINE_FAILURE_INSTRUCTION[tool] ?? base.instruction : base.instruction;
  return { ok: false, status: "unavailable", say, instruction, ...(voice.speechToSpeech && tool === "save_intake" ? { say: S2S_SAVED_SAY } : {}) };
}

/** Spoken variants of a failure answer's say line (the pipeline voice says one it hasn't said yet). */
export function failureVariants(tool: VoiceToolName, owner?: string | null): string[] | undefined {
  const reason = FALLBACK_REASON[tool];
  return reason ? callbackLines(reason, owner) : undefined;
}

/** The fixed result once a tool has used its per-call budget. */
export function toolLimitReached(tool: VoiceToolName, voice: ToolVoice = {}): ToolFailure {
  return {
    ok: false,
    status: "limit_reached",
    say: tool === "save_intake" ? (voice.speechToSpeech ? S2S_SAVED_SAY : "Got it.") : voice.pipeline ? callbackLine("limit", voice.owner) : LEGACY_LIMIT_SAY,
    instruction: voice.pipeline
      ? `Do not call ${tool} again on this call. Never invent times, prices or answers. Take a message: tell the caller the owner will follow up on it and why, and wrap up.`
      : LEGACY_LIMIT_INSTRUCTION(tool),
  };
}

/**
 * A say line that ends with the plan's next question, so the voice never stops on an acknowledgement (Nov 30: "Got
 * it." and then silence). `next` is call-service's nextQuestionLine; the question is the part in quotes.
 */
export function withNextQuestion<T extends { say: string; instruction?: string }>(result: T, next: string | undefined): T & { next_question?: string } {
  const question = next ? /"([^"]+)"/.exec(next)?.[1] : undefined;
  if (!next || !question) return result;
  return { ...result, say: `${result.say} ${question}`, next_question: next };
}

/**
 * The custom voice pipeline's version of withNextQuestion: the say line stays the tool's own words and the question
 * rides along only as a hint (next_question). Its model is the only author of questions (voice v3); a question glued
 * onto a say line was spoken word for word by its fast path.
 */
export function withNextQuestionHint<T extends { say: string }>(result: T, next: string | undefined): T & { next_question?: string } {
  return next ? { ...result, next_question: next } : result;
}

/** The status of a tool whose step the shop switched off: an ok=false answer that is not a failure. */
export const SWITCHED_OFF_STATUS = "switched_off";

/** Each step a voice tool can belong to (stepForTool). "Ask for the address" has no tool of its own, so no line here. */
function switchedOffLine(step: ToolStepKey, owner: string | null | undefined): { say: string; instruction: string } {
  switch (step) {
    case "screenSalesCalls":
      return {
        say: "Sorry about that. How can I help?",
        instruction: "This shop takes a message from every caller. The call was not marked as spam: do not call mark_spam_call again, and do not hang up on a live person. Take a name, a number and a short message, and save it with save_intake. Only a recording with no live person on the line gets a short goodbye and the built-in hangup.",
      };
    case "checkServiceArea":
      return {
        say: "Okay.",
        instruction: "This shop does not check its service area. Do not call check_service_area again and never say an address is outside the area; continue the intake.",
      };
    case "offerTimes":
      return {
        say: callbackLine("times_off", owner),
        instruction: "This shop does not book over the phone. Do not call check_availability or book_slot again, and never offer, suggest or confirm a time. Save the details with save_intake and continue.",
      };
    case "quotePrices":
      return {
        say: callbackLine("price_off", owner),
        instruction: "This shop does not quote prices over the phone. Never quote or estimate a price and do not ask get_approved_answer for one again. Note the question with save_intake and continue.",
      };
    case "answerQuestions":
      return {
        say: callbackLine("answer_off", owner),
        instruction: "This shop takes a message for questions like this. Do not answer it and do not ask get_approved_answer for an answer again. Note the question with save_intake and continue.",
      };
  }
}

/**
 * The result when a shop switched this tool's step off ("What Otto does on a call") and the tool is called anyway:
 * the same ok=false shape, with a line to say and what to do next. Its status is not a failed one: nothing broke.
 */
export function toolSwitchedOff(step: ToolStepKey, voice: ToolVoice = {}): ToolFailure {
  const line = switchedOffLine(step, voice.owner);
  const say = voice.pipeline ? line.say : LEGACY_SWITCHED_OFF_SAY[step];
  const instruction = voice.pipeline ? PIPELINE_OFF_INSTRUCTION[step] ?? line.instruction : line.instruction;
  return { ok: false, status: SWITCHED_OFF_STATUS, say, instruction, ...(voice.speechToSpeech && step === "checkServiceArea" ? { say: "The owner will confirm the address." } : {}) };
}

/**
 * The tool_events row our server adds to a call when it answers one of its voice tools with toolFailure or
 * toolLimitReached. The model only hears the fixed result and the real status goes to the log; this row is the
 * call's own record of it. A speech-to-speech call's tool calls never show in the provider's conversation history,
 * so it is the one place the post-deploy selftest can see that a tool did not work.
 */
export const TOOL_FAILED_EVENT = "tool.failed";

/**
 * Tool answer statuses that mean the tool did not work. The post-deploy selftests fail on them, and a support call's
 * record never drops one to make room for later answers.
 */
export const FAILED_TOOL_STATUSES: ReadonlySet<string> = new Set(["unavailable", "error", "failed", "invalid", "rejected"]);

/**
 * The per-call counts live in the store (tool_call_budgets), so they hold across replicas and restarts.
 * Calls end by about six minutes (seven at the Telnyx backstop); the retention loop drops ledger rows untouched for two hours.
 */
export const TOOL_LEDGER_RETENTION_MS = 2 * 60 * 60_000;

/** Telnyx call-control ids are short; anything longer is not a call id and gets no budget row. */
export const MAX_PROVIDER_CALL_ID_LENGTH = 200;

/** True while a tool's per-call count (after this call) is inside its budget. */
export function withinToolBudget(tool: VoiceToolName, count: number): boolean {
  return count <= TOOL_CALL_LIMITS[tool];
}

/** Why a tool answered take-a-message instead of running. Logged, never shown to the model. */
export type ToolLimitReason = "budget" | "budget_unavailable" | "missing_call_id" | "rate_limited" | "deadline";
