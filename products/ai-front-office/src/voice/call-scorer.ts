import type { BusinessConfig } from "../domain/models.js";
import { buildCallPlan, CALLER_GOODBYE_CUE, FORCE_TURN_LINE, isServerNote, saysGoodbye, stepAskedBy, stepsReportedBy, type PlanStepId } from "../domain/call-plan.js";
import { normalizeCustomQuestions } from "../domain/call-steps.js";
import { triageEmergency } from "../domain/triage.js";

/**
 * The automatic score of one speech-to-speech call, from its conversation messages (Telnyx's Conversations API, the
 * same shape the lab calls were saved in). The real-call rounds of the Nemotron fix plan pass or fail on it:
 * - steps_in_order: the voice reached the shop's steps in the configured order (a question asked, a lookup's result
 *   passed on), and reached every one, the area check and open times included (once the call reached its recap).
 * - callback_after_name: the first question after the name is the callback number.
 * - no_short_turn_without_question: no voice turn of five words or fewer without a question (a goodbye aside).
 * - no_repeated_line: the voice never said the same line (three words or more) twice.
 * - owner_alert: in an emergency, the owner's alert went out within 15 s of the caller's words (needs ownerAlertMs).
 * - server_hangup: the server hung up within 6 s of the voice's goodbye (needs hangup).
 * - no_idle_timeout_end: the call did not end on Telnyx's caller-silence timeout.
 * A check that cannot be judged from what was given is "unknown", never a pass.
 */
export interface ScoredMessage {
  role: string;
  text: string;
  /** Milliseconds from the start of the conversation. */
  startMs: number | null;
  endMs: number | null;
  toolCalls: string[];
}

export interface CallScoreInput {
  messages: ScoredMessage[];
  config: Pick<BusinessConfig, "callSteps" | "customQuestions" | "emergencyKeywords" | "emergencyThreshold">;
  /** The questions this call was asked (default: the shop's list). */
  questions?: readonly string[];
  /** When the owner's alert was queued, ms from the start of the conversation. */
  ownerAlertMs?: number | null;
  /** When the call ended and who ended it. */
  hangup?: { atMs: number; by: "server" | "caller" | "voice" | "idle_timeout" | "unknown" } | null;
  /** Telnyx's caller-silence timeout for the call, in seconds. */
  idleTimeoutSecs?: number;
}

export type CheckResult = { pass: boolean | null; detail: string };

export interface CallScore {
  pass: boolean;
  mode: "normal" | "emergency";
  asked: PlanStepId[];
  forcedTurns: number;
  checks: Record<"steps_in_order" | "callback_after_name" | "no_short_turn_without_question" | "no_repeated_line" | "owner_alert" | "server_hangup" | "no_idle_timeout_end", CheckResult>;
}

/** The owner's alert must go out this soon after the caller reports danger. */
export const ALERT_WITHIN_MS = 15_000;
/** The server's hang-up must come this soon after the voice's goodbye. */
export const HANGUP_WITHIN_MS = 6_000;

const words = (text: string) => text.match(/[A-Za-z0-9']+/g)?.length ?? 0;
const lineKey = (text: string) => text.toLowerCase().replace(/[^a-z0-9' ]/g, " ").replace(/\s+/g, " ").trim()
  .replace(/^(?:(?:okay|ok|alright|all right|got it|good|great|thanks|thank you|sure|right|so)\s+)+/, "");

export function scoreCall(input: CallScoreInput): CallScore {
  const questions = input.questions ?? normalizeCustomQuestions(input.config.customQuestions);
  const said = input.messages.filter((message) => message.role === "assistant" && message.text.trim() && message.toolCalls.length === 0);
  const caller = input.messages.filter((message) => message.role === "user" && message.text.trim());
  const forcedTurns = caller.filter((message) => message.text.trim() === FORCE_TURN_LINE).length;
  const callerWords = caller.filter((message) => !isServerNote(message.text));
  const danger = callerWords.find((message) => triageEmergency(message.text, input.config).emergency) ?? null;
  const mode = danger ? "emergency" : "normal";
  // An urgent call that turns life-safety later ("no heat", then "I smell gas") must still give the safety line.
  const lifeSafety = callerWords.some((message) => triageEmergency(message.text, input.config).severity === "life_safety");
  const plan = buildCallPlan(input.config, mode, questions, { lifeSafety });
  const order = new Map(plan.map((step, index) => [step.id, index]));

  // The first time each step was reached, in call order: a question asked, or a lookup's result the voice passed on
  // (the area, open times, the safety line), or the lookup itself on the backend.
  const asked: PlanStepId[] = [];
  const reach = (step: PlanStepId | null | undefined) => { if (step && order.has(step) && !asked.includes(step)) asked.push(step); };
  for (const message of input.messages) {
    if (message.role !== "assistant") continue;
    for (const tool of message.toolCalls) reach(tool === "check_service_area" ? "area" : tool === "check_availability" ? "times" : null);
    if (!message.text.trim() || message.toolCalls.length > 0) continue;
    for (const step of stepsReportedBy(plan, message.text)) reach(step);
    reach(stepAskedBy(plan, message.text));
  }
  // The safety line belongs where the danger was reported, which may be after the name and number: it is checked
  // for being said, never for its place.
  const placed = asked.filter((step) => step !== "safety");
  const outOfOrder = placed.filter((step, index) => index > 0 && (order.get(step) ?? 0) < (order.get(placed[index - 1]!) ?? 0));
  const reachedEnd = mode === "emergency" || asked.includes("recap");
  const neverAsked = reachedEnd ? plan.filter((step) => !asked.includes(step.id)).map((step) => step.id) : [];
  const steps: CheckResult = {
    pass: outOfOrder.length === 0 && neverAsked.length === 0,
    detail: `reached ${asked.join(" > ") || "nothing"}${outOfOrder.length ? `; out of order: ${outOfOrder.join(", ")}` : ""}${neverAsked.length ? `; never reached: ${neverAsked.join(", ")}` : ""}`,
  };

  const nameAt = asked.indexOf("name");
  const callback: CheckResult = nameAt < 0
    ? { pass: false, detail: "the name was never asked" }
    : { pass: asked[nameAt + 1] === "callback", detail: `after the name: ${asked[nameAt + 1] ?? "nothing"}` };

  // A goodbye is short and has no question by nature; so are the last lines once the caller is done.
  const short = said.filter((line) => words(line.text) <= 5 && !/\?/.test(line.text) && !saysGoodbye(line.text));
  const shortTurns: CheckResult = { pass: short.length === 0, detail: short.length ? `${short.length}: ${short.map((line) => JSON.stringify(line.text.trim())).slice(0, 6).join(", ")}` : "none" };

  const seen = new Map<string, number>();
  for (const line of said) {
    const key = lineKey(line.text);
    if (words(key) >= 3) seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const repeats = [...seen.entries()].filter(([, count]) => count > 1);
  const repeated: CheckResult = { pass: repeats.length === 0, detail: repeats.length ? repeats.slice(0, 4).map(([key, count]) => `${count}x "${key.slice(0, 60)}"`).join(", ") : "none" };

  const alert: CheckResult = !danger
    ? { pass: true, detail: "no emergency on this call" }
    : input.ownerAlertMs == null
      ? { pass: null, detail: "emergency, but no alert time given" }
      : (() => {
          const from = danger.endMs ?? danger.startMs ?? 0;
          const after = input.ownerAlertMs - from;
          return { pass: after <= ALERT_WITHIN_MS, detail: `alert ${(after / 1000).toFixed(1)} s after the caller's words` };
        })();

  const goodbye = [...said].reverse().find((line) => saysGoodbye(line.text)) ?? null;
  const hangup: CheckResult = !input.hangup
    ? { pass: null, detail: "no hang-up time given" }
    : input.hangup.by !== "server"
      ? { pass: input.hangup.by === "caller" ? null : false, detail: `hung up by ${input.hangup.by}` }
      : !goodbye
        ? { pass: false, detail: "the server hung up, but the voice never said goodbye" }
        : (() => {
            const gap = input.hangup!.atMs - (goodbye.endMs ?? goodbye.startMs ?? 0);
            return { pass: gap >= 0 && gap <= HANGUP_WITHIN_MS, detail: `hang-up ${(gap / 1000).toFixed(1)} s after the goodbye` };
          })();

  const idle: CheckResult = (() => {
    if (!input.hangup) return { pass: null, detail: "no hang-up time given" };
    if (input.hangup.by === "idle_timeout") return { pass: false, detail: "ended on the idle timeout" };
    if (input.hangup.by !== "unknown") return { pass: true, detail: `ended by ${input.hangup.by}` };
    // Who ended it is unknown: an end exactly one idle timeout after the last words (anyone's) is the timeout.
    const timeout = (input.idleTimeoutSecs ?? 30) * 1000;
    const lastWords = Math.max(...input.messages.filter((message) => message.text.trim() && message.text.trim() !== CALLER_GOODBYE_CUE).map((message) => message.endMs ?? message.startMs ?? 0), 0);
    const gap = input.hangup.atMs - lastWords;
    return Math.abs(gap - timeout) <= 1_500 ? { pass: false, detail: `ended ${(gap / 1000).toFixed(1)} s after the last words: the idle timeout` } : { pass: true, detail: `ended ${(gap / 1000).toFixed(1)} s after the last words` };
  })();

  const checks = { steps_in_order: steps, callback_after_name: callback, no_short_turn_without_question: shortTurns, no_repeated_line: repeated, owner_alert: alert, server_hangup: hangup, no_idle_timeout_end: idle };
  return { pass: Object.values(checks).every((check) => check.pass === true), mode, asked, forcedTurns, checks };
}

/**
 * Telnyx Conversations API messages (GET /v2/ai/conversations/{id}/messages) as scored messages, timed from the
 * start of the conversation. A spoken assistant message carries metadata.live_start_ms/live_end_ms on the same clock
 * as sent_at, so the clock's zero is the first such message's sent_at minus its live_start_ms.
 */
export function fromTelnyxMessages(raw: ReadonlyArray<Record<string, unknown>>): ScoredMessage[] {
  const sorted = [...raw].sort((a, b) => (at(a.sent_at) || at(a.created_at)) - (at(b.sent_at) || at(b.created_at)));
  const zero = conversationZero(sorted);
  return sorted.map((message) => {
    const live = meta(message);
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls.map((call) => {
      const value = call as Record<string, unknown>;
      const fn = value.function as Record<string, unknown> | undefined;
      return String(fn?.name ?? value.name ?? "unknown");
    }) : [];
    const start = typeof live.live_start_ms === "number" ? live.live_start_ms : Number.isFinite(at(message.sent_at)) ? at(message.sent_at) - zero : null;
    const end = typeof live.live_end_ms === "number" ? live.live_end_ms : Number.isFinite(at(message.ended_at)) ? at(message.ended_at) - zero : null;
    return { role: String(message.role ?? ""), text: String(message.text ?? message.content ?? ""), startMs: start, endMs: end, toolCalls: calls };
  });
}

const at = (value: unknown) => (typeof value === "string" && value ? Date.parse(value) : NaN);
const meta = (message: Record<string, unknown>) => (message.metadata && typeof message.metadata === "object" ? message.metadata as Record<string, unknown> : {});

/** The wall-clock time (ms since epoch) of a conversation's zero, the clock its live_start_ms/live_end_ms count from. */
export function conversationZero(raw: ReadonlyArray<Record<string, unknown>>): number {
  const sorted = [...raw].sort((a, b) => (at(a.sent_at) || at(a.created_at)) - (at(b.sent_at) || at(b.created_at)));
  const anchor = sorted.find((message) => typeof meta(message).live_start_ms === "number" && Number.isFinite(at(message.sent_at)));
  return anchor ? at(anchor.sent_at) - (meta(anchor).live_start_ms as number) : at(sorted[0]?.sent_at) || at(sorted[0]?.created_at) || 0;
}
