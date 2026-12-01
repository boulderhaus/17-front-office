import { callSteps } from "./call-steps.js";
import { callerSpeech } from "./call-transcript.js";
import { evaluateServiceArea } from "./config.js";
import type { BusinessConfig, CollectedCallFields, EmergencyDecision } from "./models.js";
import { fitSentences, withoutPhoneNumbers } from "./owner-sms.js";

/**
 * The call's summary: one or two short sentences, in everyday words, about what the caller wanted and anything the
 * owner must know, written by a text model when the call ends ("Kitchen sink is backing up. Wants someone tomorrow
 * morning."). The owner's text and email lead with it, in place of the caller's raw words. Kept on the call
 * (fields.summary) so the app can show it too. When no model answers in time, nothing is kept and every text and
 * email reads exactly as before (the saved problem).
 */

/** The longest summary kept on a call. */
export const CALL_SUMMARY_MAX = 140;
/** The longest transcript the model reads: a five-minute call fits well within it. */
const TRANSCRIPT_MAX = 8_000;

/** What the model reads about one call (callSummaryMessages takes any phone number out of it). */
export interface CallSummaryFacts {
  /** The shop's name and the services it offers (config.businessName, config.serviceCategories). */
  shop: string;
  services: string[];
  /** The problem Otto saved, as it was saved. */
  problem: string;
  address: string | null;
  /** Where the address sits against the shop's service area: null when not checked or unknown. */
  area: "inside" | "outside" | null;
  /** The time the caller asked for, in the shop's words ("Wants tomorrow 10am"), when there is one. */
  wants: string | null;
  /** The emergency the call raised, in a few words, when it raised one. */
  emergency: { lifeSafety: boolean; what: string | null } | null;
  /** The caller asked for the owner or a person. */
  askedForOwner: boolean;
  /** "Caller: ..." and "Otto: ..." lines. */
  transcript: string | null;
}

export interface ChatMessage {
  role: "system" | "user";
  content: string;
}

/**
 * Writes the summary: the model's answer as it came (cleanCallSummary tidies it), or null. It may throw. The call
 * service gives it a few seconds (`signal` fires then) and keeps the saved problem when it fails or is late.
 */
export type CallSummarizer = (request: { tenantId: string; messages: ChatMessage[]; signal: AbortSignal }) => Promise<string | null>;

/** What the model reads, from the call as it ends: its saved fields, transcript and emergency, and the shop. */
export function callSummaryFacts(input: {
  config: BusinessConfig;
  fields: CollectedCallFields;
  transcript: string | null;
  emergency: EmergencyDecision | null;
  wants: string | null;
}): CallSummaryFacts {
  const { config, fields } = input;
  const checked = callSteps(config).checkServiceArea && fields.address?.trim() ? evaluateServiceArea(fields.address, config).status : null;
  const evidence = input.emergency?.evidence.map((item) => item.replace(/^(?:configured keyword|model judgment):\s*/i, "").trim()).find(Boolean) ?? null;
  return {
    shop: config.businessName,
    services: config.serviceCategories,
    problem: fields.problemDescription,
    address: fields.address,
    area: checked === "covered" ? "inside" : checked === "outside" ? "outside" : null,
    wants: input.wants,
    emergency: input.emergency?.emergency ? { lifeSafety: input.emergency.severity === "life_safety", what: evidence } : null,
    askedForOwner: fields.humanRequested,
    transcript: input.transcript,
  };
}

/** True when the call says something to sum up: the caller spoke a few words, or Otto saved a problem. */
export function hasSomethingToSummarize(facts: Pick<CallSummaryFacts, "problem" | "transcript">): boolean {
  return facts.problem.trim().length > 0 || callerSpeech(facts.transcript).split(/\s+/).filter(Boolean).length >= 3;
}

/**
 * The model's instructions and the call. The rules: what the caller wants and what the owner must know (an emergency
 * or safety risk, an address outside the area, a time, a price question), one or two short sentences of everyday
 * words, about the caller in the third person, no name, no phone number, no greeting or filler, nothing invented,
 * and "NONE" when the caller never said what they wanted.
 */
export function callSummaryMessages(facts: CallSummaryFacts): ChatMessage[] {
  const services = facts.services.map((item) => item.trim()).filter(Boolean).slice(0, 6);
  const system = [
    `You write the note a busy owner of ${scrub(facts.shop) || "a home service shop"}${services.length ? ` (${services.join(", ")})` : ""} reads in a text about one phone call. Otto, the shop's AI phone assistant, answered the call.`,
    "Say what the caller wants. Add anything the owner must know: an emergency or a safety risk, an address outside the shop's area, a day or time they want, a question about price.",
    "Rules:",
    `- 1 or 2 short sentences, ${CALL_SUMMARY_MAX} characters at most in all.`,
    "- Plain everyday words, terse, like a text from a coworker. Start with what's wrong or what they want.",
    "- About the caller in the third person. Never write their name, any phone number, or the shop's name.",
    "- No greeting, no filler, no \"the caller said\", \"caller stated\" or \"customer reports\". No quotes, labels, lists or emoji. Never use a dash between words.",
    "- Only facts from this call. Never guess and never add anything. Leave out what isn't known.",
    "- If the caller never said what they wanted, reply with only: NONE",
    "Examples of the style:",
    "Smells gas at home and wants help fast. Address is outside your area.",
    "Kitchen sink is backing up. Wants someone tomorrow morning.",
    "Wants a price on a new water heater. Asked you to call back.",
  ].join("\n");
  const saved = [
    `Problem Otto saved: ${scrub(facts.problem) || "(none)"}`,
    `Address: ${scrub(facts.address ?? "") || "(none)"}`,
    `Service area: ${facts.area === "outside" ? "the address is OUTSIDE the shop's area" : facts.area === "inside" ? "inside the shop's area" : "not checked"}`,
    `Time they want: ${scrub(facts.wants ?? "") || "(none)"}`,
    `Emergency: ${facts.emergency ? `yes${facts.emergency.lifeSafety ? ", a safety risk" : ""}${facts.emergency.what ? ` (${scrub(facts.emergency.what)})` : ""}` : "no"}`,
    `Asked for the owner: ${facts.askedForOwner ? "yes" : "no"}`,
  ].join("\n");
  const transcript = scrub(facts.transcript ?? "", true).slice(0, TRANSCRIPT_MAX).trim() || "(no transcript)";
  return [
    { role: "system", content: system },
    { role: "user", content: `${saved}\n\nTranscript:\n${transcript}\n\nWrite the note now.` },
  ];
}

/**
 * The model's answer as the call keeps it, or null when there is nothing usable: one line, no "Summary:" label, no
 * quotes around it, no "the caller said", no dash between words, no phone number, at most CALL_SUMMARY_MAX
 * characters, cut after a whole sentence where possible, else at a word.
 */
export function cleanCallSummary(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let text = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:summary|note|text)\s*:\s*/i, "")
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .trim();
  if (!text || /^none\b\W*$/i.test(text)) return null;
  text = text
    .replace(/\s*[—–]\s*/g, ", ")
    .replace(/\s+-\s+/g, ", ")
    .replace(/(^|[.!?]\s+)(?:the\s+)?(?:caller|customer|client)\s+(?:said|says|stated|states|reported|reports|mentioned|mentions|explained|explains|indicated|indicates|noted|notes)\s+(?:that\s+)?/gi, "$1");
  text = withoutPhoneNumbers(text)
    .replace(/\s*(?:\b(?:at|on|to|is|number)\s+)?\(number\)/gi, "")
    .replace(/\s+([.,!?;:])/g, "$1")
    .replace(/,\s*([.!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
  text = text.replace(/(^|[.!?]\s+)([a-z])/g, (_match, lead: string, letter: string) => `${lead}${letter.toUpperCase()}`);
  const kept = fitSentences(text, CALL_SUMMARY_MAX);
  return kept.replace(/[^A-Za-z]/g, "").length >= 6 ? kept : null;
}

/** One line, no phone number. A transcript keeps its lines. */
function scrub(value: string, keepLines = false): string {
  const scrubbed = withoutPhoneNumbers(value);
  return keepLines ? scrubbed.replace(/[ \t]+/g, " ") : scrubbed.replace(/\s+/g, " ").trim();
}
