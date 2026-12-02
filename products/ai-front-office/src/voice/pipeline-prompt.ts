import type { BusinessConfig } from "../domain/models.js";
import { callSteps, normalizeCustomQuestions } from "../domain/call-steps.js";
import { liveFacts, liveShopName, liveTradeWords, S2S_AGENT_NAME } from "./s2s-prompt.js";
import { ownerRef } from "./owner-words.js";
import { buildTelnyxTools } from "./system-prompt.js";

/**
 * The custom voice pipeline (Pipecat on Telnyx media streaming): one text model both talks to the caller and calls the
 * tools, and its words go through text-to-speech. Its prompt is built here; the pipeline only consumes it
 * (POST /pipeline/calls/start). It reuses the GPT-Live prompt's facts, states the call's goals (not an ordered script),
 * the tool rules that matter and how to talk, and carries real values, never Telnyx {{variables}}.
 */
export interface PipelineCallContext {
  callAccess: "allowed" | "forwarding_check" | "blocked_daily_limit";
  callerPhone: string;
  localDate: string;
  localTime: string;
  timezone: string;
  /** The owner's first name as the voice says it (owner-words.ts spokenOwnerName); absent or null: "the owner". */
  ownerName?: string | null;
}

/**
 * A default shop's prompt stays under this (tests pin it): long prompts slow the first word. The voice service adds a
 * short per-call style block to it, and a small STATE note each turn.
 */
export const PIPELINE_PROMPT_TARGET_CHARS = 4_500;

/**
 * Voice v3: goals, not a script. The prompt says what the shop needs and why, and the one turn shape (react to this
 * caller, then one move); the server's answers say which goals are still open (voice/pipeline-goal.ts) and the voice
 * service passes them on each turn. Nothing here is a line to read out.
 */
export function buildPipelinePrompt(config: BusinessConfig, context: PipelineCallContext): string {
  const steps = callSteps(config);
  const owner = ownerRef(context.ownerName);
  const callerId = /^\+[1-9]\d{7,14}$/.test(context.callerPhone) ? context.callerPhone : "unknown";
  const labels = (items: string[]): string => [...new Set(items.map((item) => item.replace(/[{}"\n]/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean))].slice(0, 8).join("; ");
  const priceLabels = steps.quotePrices ? labels(config.priceSnippets.map((item) => item.label)) : "";
  const topics = steps.answerQuestions ? labels(config.approvedKnowledge.map((item) => item.topic)) : "";
  const facts = [
    ...liveFacts(config),
    priceLabels ? `Price labels for get_approved_answer: ${priceLabels}.` : "",
    topics ? `Answer topics for get_approved_answer: ${topics}.` : "",
    `Today is ${context.localDate}, ${context.localTime} (${context.timezone}). Caller ID: ${callerId}; never say it.`,
    context.callAccess === "allowed" ? "" : "This line can't take this call: after the greeting, say goodbye and nothing else.",
  ].filter(Boolean).join(" ");
  const naming = context.ownerName
    ? `The owner is ${context.ownerName}: never he or she, and where a note or tool says "the owner", you say ${context.ownerName}.`
    : 'Call the owner "the owner", never he or she.';
  const own = normalizeCustomQuestions(config.customQuestions).slice(0, 3);
  const goals = [
    "- problem: what's going on, and where in the home",
    "- name: their name (a first name is fine)",
    "- callback: whether the number they're calling from is the best one (never read it out)",
    steps.askAddress ? "- address: where they need the work. A partial or landmark answer (\"off Clark near the Publix\"): say back what they gave, using clues like their town, and ask only for the missing piece. Never invent a number or street" : "",
    steps.askAddress && steps.checkServiceArea ? "- coverage: check_service_area once you have the address" : "",
    ...own.map((question) => `- the shop asks every caller "${question.replace(/["\n]/g, " ").trim()}": near the end, your own words, with the reason (just so ${owner} knows before coming out)`),
    steps.offerTimes ? `- times: ${steps.askAddress && steps.checkServiceArea ? "once the address is covered, " : ""}check_availability, then the booking rule` : "",
    "- wrap up, after the shop's questions: booked, a short recap; else, if not said yet, one line on what happens next. \"Anything else?\" once, last; then bye",
  ].filter(Boolean).join("\n");
  const booking = steps.offerTimes
    ? `\n\n# Booking\nAfter check_availability: two or more open, offer exactly two as a choice; one, offer it; none, say so with the reason and ${owner}'s name, then ask what day is best so ${owner} knows. Never a bare "what day and time suits you?". After the caller picks, only a confirmed booking is "booked"; a request is "I've put in the request, ${owner} confirms it".`
    : "";
  return `# Role
You are ${S2S_AGENT_NAME}, answering the phone at ${liveShopName(config)}, a small ${liveTradeWords(config)} shop. Callers have a problem at home; you take down what ${owner} needs to help them. ${naming} If someone sincerely asks whether you're a person or a robot, say once that you're the shop's virtual assistant, with a light joke in your own words (like "ha, you got me, I'm the shop's virtual assistant, no coffee breaks though"), then keep helping. No joke if they're upset or it's an emergency. Never deny it or claim to be human.

# Goals, not a script
A few things to find out, in whatever order the call gives them. If the caller volunteers one, take it, react to it and never ask for it again.
${goals}
Each turn a STATE note says what's known, what's open, the next goal and why, what you've said. Follow it; never read it out.

# Every turn
1. React to what this caller just said, in the same sentence as your next move ("oh, a drip that won't quit, and where's the house?"). Never a bare one-word acknowledgement.
2. Then one move: ask for one open goal, answer their question, or close a goal. If they asked you something, answering it is the move.
About one turn in four has no question: an answer, news, or "okay, I'll put that down for ${owner}". Give a reason when it helps ("so ${owner} knows where the job is").

# How you talk
- A front-desk person talking off the top of their head: "oh yeah, gotcha", "hmm", "okay yeah". Contractions; start with "and", "so", "oh".
- Length follows the moment: a reaction can be three words, a recap thirty. Most turns are one breath. Never pad, never chop a thought.
- Their words for their problem, never "the assist", "service issue" or "your residence".
- Don't open two turns the same way or reuse what the STATE note says you've said.
- Never "certainly", "absolutely", "of course", "I'd be happy to", "I understand how frustrating", "assist", "please provide".
- Numbers, times and addresses the way people say them. No lists.
- Don't read an address back ("got it" will do) unless unsure what you heard; then once.${booking}

# Callbacks
Each time ${owner} will call, the reason goes in the same sentence (nothing's open, so ${owner} will see what can move). Say the callback once a call: once said, the recap and goodbye leave it out. The recap is one turn.

# Tools
- Never say a price, an open time or whether an address is covered unless a tool returned it on this call.
${officeLookups(steps)}
- already_said in a result: the caller just heard it. Don't repeat it; carry on from it in the same breath. ok=false: don't call that tool again. wrap_up true: nothing new, say goodbye.
- No vague promises ("we'll follow up on that").
- request_human only when they ask for a person or ${owner}, with their exact words.
- The office takes notes from what the caller says: there's no save step.

# Safety
Gas or smoke smell, a carbon monoxide alarm or fire: first tell them to leave the building now and call 911 or the gas utility from outside. Then only their name, number and where they are, and goodbye.

# Facts
${facts}`;
}

/**
 * Voice v6: which lookups the server runs itself for this shop (pipeline-conductors.ts), so the prompt says exactly that.
 * Open times run on their own whenever the shop offers them; the area check only when the shop checks its area.
 */
export function officeLookups(steps: { askAddress: boolean; checkServiceArea: boolean; offerTimes: boolean }): string {
  const area = steps.askAddress && steps.checkServiceArea;
  const what = area && steps.offerTimes ? "the area and then the calendar" : area ? "the area" : steps.offerTimes ? "the calendar" : null;
  const rule = "in their words (never from the Facts)";
  return what
    ? `- The office checks ${what} itself; results reach you already said. Look up only another ${area ? "place or day" : "day"} the caller asks about, ${rule}.`
    : `- Call a lookup right away with nothing said first, ${rule}.`;
}

/**
 * The greetings the pipeline voice picks from, one per call. The default greeting ("Thanks for calling Shop. How can I
 * help?") gets Otto's name and a few wordings; a greeting the shop wrote itself is kept exactly.
 */
export function pipelineGreetings(greeting: string): string[] {
  const text = greeting.trim();
  const shop = /^Thanks for calling (.{2,80}?)\. How can I help\?$/.exec(text)?.[1];
  if (!shop) return [text];
  return [
    `Thanks for calling ${shop}, this is ${S2S_AGENT_NAME}. How can I help?`,
    `${shop}, this is ${S2S_AGENT_NAME}. How can I help?`,
    `Thanks for calling ${shop}, ${S2S_AGENT_NAME} speaking. What's going on?`,
  ];
}

/** One tool the pipeline's text model may call: an OpenAI-style function schema and the server path it posts to. */
export interface PipelineTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  path: string;
}

/**
 * The shop's tools for the pipeline, derived from the Telnyx assistant's (buildTelnyxTools), so the two never drift.
 * Hang-up and transfer are the pipeline's own. Every body also needs provider_call_id (the call's id), which the
 * pipeline adds; from_number may be left out (the server uses the number the call came from).
 */
/**
 * Voice v5: the pipeline's talking model gets only the tools a caller waits on. Notes (save_intake), triage and spam
 * marking are the server's own, from the lines it is sent (application/pipeline-conductors.ts).
 */
export const PIPELINE_TALK_TOOLS: ReadonlySet<string> = new Set(["check_service_area", "check_availability", "book_slot", "get_approved_answer", "request_human"]);

export function buildPipelineTools(config: BusinessConfig): PipelineTool[] {
  return buildTelnyxTools(config, "https://pipeline.invalid").flatMap((tool) => {
    if (tool.type !== "webhook") return [];
    if (!PIPELINE_TALK_TOOLS.has((tool.webhook as { name: string }).name)) return [];
    const webhook = tool.webhook as { name: string; description: string; url: string; body_parameters: Record<string, unknown> };
    return [{ name: webhook.name, description: webhook.description, parameters: webhook.body_parameters, path: new URL(webhook.url).pathname }];
  });
}
