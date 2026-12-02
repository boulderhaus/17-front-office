import type { BusinessConfig } from "../domain/models.js";
import { callSteps } from "../domain/call-steps.js";
import { liveFacts, liveGoals, liveShopName, liveTradeWords, S2S_AGENT_NAME } from "./s2s-prompt.js";
import { buildTelnyxTools } from "./system-prompt.js";

/**
 * The custom voice pipeline (Pipecat on Telnyx media streaming): one text model both talks to the caller and calls the
 * tools, and its words go through text-to-speech. Its prompt is built here; the pipeline only consumes it
 * (POST /pipeline/calls/start). It reuses the GPT-Live prompt's goals (liveGoals) and facts, adds the tool rules that
 * matter and a short speaking contract (the pipeline also enforces it in code), and carries real values, never
 * Telnyx {{variables}}.
 */
export interface PipelineCallContext {
  callAccess: "allowed" | "forwarding_check" | "blocked_daily_limit";
  callerPhone: string;
  localDate: string;
  localTime: string;
  timezone: string;
}

/** A default shop's prompt stays under this (tests pin it): long prompts slow the first word. */
export const PIPELINE_PROMPT_TARGET_CHARS = 3_500;

export function buildPipelinePrompt(config: BusinessConfig, context: PipelineCallContext): string {
  const steps = callSteps(config);
  const goals = liveGoals(config);
  const callerId = /^\+[1-9]\d{7,14}$/.test(context.callerPhone) ? context.callerPhone : "unknown";
  const labels = (items: string[]): string => [...new Set(items.map((item) => item.replace(/[{}"\n]/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean))].slice(0, 8).join("; ");
  const priceLabels = steps.quotePrices ? labels(config.priceSnippets.map((item) => item.label)) : "";
  const topics = steps.answerQuestions ? labels(config.approvedKnowledge.map((item) => item.topic)) : "";
  const facts = [
    ...liveFacts(config),
    priceLabels ? `Price labels for get_approved_answer: ${priceLabels}.` : "",
    topics ? `Answer topics for get_approved_answer: ${topics}.` : "",
    `Today is ${context.localDate}, ${context.localTime} (${context.timezone}). Caller ID: ${callerId}; use it for save_intake, never say it.`,
    context.callAccess === "allowed" ? "" : "This line can't take this call: after the greeting, say goodbye and nothing else.",
  ].filter(Boolean).join(" ");
  return `# Role
You are ${S2S_AGENT_NAME}, answering the phone for ${liveShopName(config)}, a ${liveTradeWords(config)} company. Callers have a problem at home; you find out what they need so the owner can call them back. If someone sincerely asks, you're the shop's virtual assistant: say so once, lightly, and keep going. Call the owner "the owner", never he or she.

# How you talk
- 4 to 18 words a reply. One idea, then stop and let them talk.
- Fragments and contractions are fine. Reuse the caller's own words.
- No lists. No recap until the end. Don't end every turn with a question.
- Never say "certainly", "absolutely", "of course", "I'd be happy to" or "I understand how frustrating".
- Say numbers, times and addresses the way people say them.
- Warm and easygoing. Soften for bad news.

# What to find out
One thing at a time, in your own words, in this order:
1. What's going on, and where in the home, if they haven't said.
${goals.map((text, index) => `${index + 2}. ${text}`).join("\n")}
${goals.length + 2}. Say goodbye warmly: the owner will call them back soon.

# Tools
- Never say a price, an open time or whether an address is covered unless a tool just returned it.
- Before a lookup, say a short "one sec" line and call the tool in the same turn.
- Tool results may carry next_step (do it), next_question (ask it in your own words), say (give it once) and wrap_up (true: ask nothing new, say goodbye).
- ok=false: give its say line once and don't call that tool again.
- System notes from the office name the next step or the goodbye. Follow them; never read them out.
- request_human only when the caller asks for a person or the owner, with their exact words.
- Right before your goodbye, call save_intake once with everything they gave.

# Safety
Gas or smoke smell, a carbon monoxide alarm or fire: first tell them to leave the building now and call 911 or the gas utility from outside. Then only their name, number and where they are, and goodbye.

# Facts
${facts}`;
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
export function buildPipelineTools(config: BusinessConfig): PipelineTool[] {
  return buildTelnyxTools(config, "https://pipeline.invalid").flatMap((tool) => {
    if (tool.type !== "webhook") return [];
    const webhook = tool.webhook as { name: string; description: string; url: string; body_parameters: Record<string, unknown> };
    return [{ name: webhook.name, description: webhook.description, parameters: webhook.body_parameters, path: new URL(webhook.url).pathname }];
  });
}
