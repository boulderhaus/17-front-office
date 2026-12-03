import type { BusinessConfig } from "../domain/models.js";
import { callSteps, normalizeCustomQuestions } from "../domain/call-steps.js";
import type { PipelineCallContext } from "./pipeline-prompt.js";
import { liveFacts, liveShopName, liveTradeWords } from "./s2s-prompt.js";
import { audioRecordingEnabled, TRANSFER_RECORDING_NOTICE } from "./system-prompt.js";
import { FIND_ADDRESS_TOOL } from "./find-address.js";

/**
 * LAB ONLY: a speech-to-speech arm on the Telnyx AI Assistant (GPT-Live), separate from every shop's own assistant.
 * LAB_S2S_ASSISTANT names it; it serves only the recorded voice lab shop (application/voice-lab.ts). Unset (production
 * default): nothing here runs and every webhook answer is exactly what it was.
 *
 * Mid-call lookups are gone: the open times are fetched when the call starts and the shop's towns are in the prompt
 * (facts, never steering). The assistant keeps book_slot, triage_call (the emergency alert) and hang-up; the intake
 * comes from the transcript at call end (call.conversation.ended), as for every Telnyx-assistant call.
 */
/** The webhook tools the lab assistant keeps (plus hang-up), copied from the shop's own assistant by scripts/lab-s2s-assistant.ts. */
export const LAB_S2S_TOOLS = ["book_slot", "triage_call"] as const;

/**
 * The lab assistant's tools for this shop's calls: LAB_S2S_TOOLS, plus find_address when the shop asks for an address
 * (the script builds that tool itself: no shop's own assistant has it outside the lean voice).
 */
export function labS2sToolNames(config: Pick<BusinessConfig, "callSteps">): string[] {
  return [...LAB_S2S_TOOLS, ...(callSteps(config).askAddress ? [FIND_ADDRESS_TOOL] : [])];
}

/** The assistant's instructions: all of it comes per call through this one dynamic variable. */
export const LAB_S2S_INSTRUCTIONS = "{{otto_prompt}}";

/** What the assistant says if the call-start webhook misses its deadline (Telnyx then uses the defaults). */
export function labS2sFallbackPrompt(config?: Pick<BusinessConfig, "callSteps">): string {
  // Without a shop (the lab script) it can't know whether the shop takes addresses: it asks only if they want a visit.
  const address = !config ? ", and, if they want someone to come out, where the job is" : callSteps(config).askAddress ? ", and the address with the town" : "";
  return `You are Otto, answering the phone for a small home-services shop. Take down what the caller needs: what's wrong, their name, whether this number is best${address}. You can't check times or prices on this call: say the owner will call them back to set a time. Gas, smoke, carbon monoxide or fire: tell them to leave the building and call 911 from outside, then call triage_call. One or two sentences a turn, one question at most. Say goodbye in one line, then hang up.`;
}

/** The lab assistant's fallback (no shop known when the call-start webhook misses its window). */
export const LAB_S2S_FALLBACK_PROMPT = labS2sFallbackPrompt();

export interface LabS2sFacts {
  /** The spoken summary of the open times plus each slot's exact start; null when none can be offered. */
  openTimes: { spoken: string; starts: string[] } | null;
  towns: string[];
}

/**
 * The call-start prompt (Dec 2, rewritten for adherence: Brock, "write it in a way that the model doesn't ignore you").
 * Few rules, in priority order; every "never" comes with the exact words to use instead; short examples of the
 * closing, recap and booking turns; a checklist to run before every reply. Per shop: its own facts, call steps and
 * tools; per call: its open times and towns (last, so the stable part stays a cacheable prefix).
 */
export function buildLabS2sPrompt(config: BusinessConfig, context: PipelineCallContext, facts: LabS2sFacts, toolNames: readonly string[] = LAB_S2S_TOOLS): string {
  const tools = new Set(toolNames);
  const steps = callSteps(config);
  const owner = context.ownerName || "the owner";
  const Owner = owner === "the owner" ? "The owner" : owner;
  const shop = liveShopName(config);
  const area = steps.askAddress && steps.checkServiceArea;
  // find_address (voice/find-address.ts): only where the tool is, and only for a shop that asks for an address.
  const findAddress = steps.askAddress && tools.has(FIND_ADDRESS_TOOL);
  const callerId = /^\+[1-9]\d{7,14}$/.test(context.callerPhone) ? context.callerPhone : "unknown";
  const labels = (items: string[]): string => [...new Set(items.map((item) => item.replace(/[{}"\n]/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean))].slice(0, 8).join("; ");
  const priceLabels = tools.has("get_approved_answer") && steps.quotePrices ? labels(config.priceSnippets.map((item) => item.label)) : "";
  const topics = tools.has("get_approved_answer") && steps.answerQuestions ? labels(config.approvedKnowledge.map((item) => item.topic)) : "";
  const own = normalizeCustomQuestions(config.customQuestions).slice(0, 3).map((question) => question.replace(/["\n]/g, " ").trim());
  const confirmLine = `${Owner} will call you to confirm the time.`;
  const callbackLine = `${Owner} will give you a call back.`;

  const canBook = Boolean(steps.offerTimes && facts.openTimes);
  const where = steps.askAddress ? "the address" : "where they are";
  const anAddress = steps.askAddress ? "an address" : "where they are";

  const rules = [
    `After your goodbye the call is over: every reply calls hangup in that same reply. Anything new they say then: a few words, "Bye now." and call hangup, all in one reply. Just "no", "okay", "thanks" or "bye": say only "Bye now." and call hangup. The one exception: a new hazard (water, sewage, gas, smoke, fire, no heat) gets triage_call; if it comes back urgent, emergency or life_safety, say its leave-now line or tip first, then ask for ${where} and a number you lack, one per reply with no goodbye, then "Bye now." and call hangup.`,
    `"Anything else for ${owner}?" once per call, never again in any words. After it, answer what they say, then close.`,
    ...(canBook || tools.has("save_intake") ? [`${canBook ? "book_slot only right after they say yes (\"yes\", \"that works\") to one exact time you named; any other answer is not a yes. Once per call, never after the goodbye. Call it with no words, and say \"You're booked\" only if it answers confirmed. " : ""}${tools.has("save_intake") ? "save_intake once per call, with the full intake, in the same reply as your goodbye line and hangup; if its result comes back first, the next thing is hangup, with no words. Never mention saving." : ""}`.trim()] : []),
    `Urgent: no goodbye or hangup (and never a silent hangup) until you have ${where} and a number that reaches them, unless they refuse, must go or go quiet. Never ask for ${anAddress} or a number and say goodbye in one reply.`,
    "At most two sentences and thirty words, one question at most, and it comes last. Periods or question marks; calm, never excited.",
    `Every number in words, never digits ("nine tomorrow morning"). The voice reads digits one by one.`,
    `Nothing booked: talk about the visit only as "${confirmLine}", never "see you then" or "you're booked".`,
    `"${callbackLine}" at most once, only when nothing is booked or something needs ${owner}.`,
    "React in a few words, then one move. Wait for the answer to your last question before asking a new one; never ask for what they said. One clarification per item, then take it as unknown and move on.",
    "Right after you ask their name, the answer is a name, even if it sounds like a place.",
  ];

  const find = [
    "What's wrong, in their words.",
    "Their name.",
    'Whether this number is the best one to reach them. If not: "What\'s the best number?" once.',
    ...(steps.askAddress ? [
      `The address: "What's the street address and town?" (one breath, no comma). Read it back as a question in its own reply, then wait: "That's one hundred Main Street in Lakeview Springs, right?" Go on after a yes; take a correction and confirm it again. A restart ("100" then "100 Main Street") replaces the first try; never join them. House numbers as said: one hundred, four eighty, eleven hundred. A county or area: which town, once.`,
      ...(findAddress ? [`A place instead (a store, landmark, cross streets): find_address with their words and town, then read its say line back as a question; never an address it didn't return.`] : []),
      ...(area ? [`Town on the shop's list (below)? Unclear town: "Sorry, which town was that?" once. A clear town not on it: "${Owner} will check whether they can get out there and call you back." Then carry on as usual.`] : []),
    ] : []),
    ...own.map((question) => `"${question}" near the end, in your own words, with why (so ${owner} knows before coming out).`),
    ...(steps.offerTimes ? [facts.openTimes
      ? `A time${area ? " (town in the area)" : ""}: offer the open times: the one when there's one, two as a choice when there are two or more; if their words fit one, ask "Does nine tomorrow work?" first. book_slot with its slot_start${steps.askAddress ? " and the full address" : ""}; "You're booked for <time>." only if it says confirmed, else "I've put in the request, and ${owner} will call you to confirm the time." No pick after two offers: "${confirmLine}"`
      : `A time: none can be offered. Ask what day suits them, then: "${confirmLine}"`] : []),
    `Close: one recap of twenty words or fewer (the problem${steps.askAddress ? ", street and town" : ""}${canBook ? ", the time" : ""}), then "Thanks for calling, bye now."${tools.has("save_intake") ? " with save_intake" : ""} and hangup.`,
  ];

  const urgent = [
    `Water or sewage damage, no heat in freezing weather and the like: triage_call at once. Say its spoken_tip as is, nothing else from it. If urgent: no times; once you have ${steps.askAddress ? "the address" : "where they are (a town plus a street or landmark)"} and a number: "${Owner} will call you as soon as possible. Thanks for calling, bye now." and hangup.`,
    `Gas, smoke, carbon monoxide or fire: triage_call, and say only: "Please leave the building now and call nine one one or the gas company from outside." Then, one per reply: "${steps.askAddress ? "Once you're outside, what's the street address and town?" : "Once you're outside, where are you?"}", then "Is this number the best one to reach you?", then "${Owner} will call you right away. Bye now." and hangup. Must go or quiet: that line at once.`,
    `"Mark it urgent": triage_call with urgent_requested true. Only if it comes back urgent: "I've flagged it urgent for ${owner}." once; again: "It's flagged urgent."`,
  ];

  const moments = [
    'Their whole turn is your own greeting echoed back: say nothing. Anything more: answer the rest.',
    tools.has("get_approved_answer")
      ? `A price or a question on the shop's lists (Facts): get_approved_answer, and say only what it returns. Other prices: "I can't give you a number on the phone, ${owner} goes over pricing with you."`
      : `Price: "I can't give you a number on the phone, ${owner} goes over pricing with you."`,
    `"Are you a real person?": "Ha, you got me, I'm the shop's virtual assistant, no coffee breaks though."`,
    'Quiet: "Are you still there?" once. Trailing off: wait.',
    ...(tools.has("request_human") ? ["They ask for a person or the owner: request_human with their exact words."] : []),
    // Exactly as the shop's own prompt says it (voice/system-prompt.ts), when the transfer is there and calls aren't recorded.
    ...(tools.has("request_human") && !audioRecordingEnabled(config) ? [`Right before invoking the transfer tool, say exactly: "Connecting you now. ${TRANSFER_RECORDING_NOTICE}" Never earlier.`] : []),
  ];

  const tooling = [
    `No lookups${findAddress ? " besides find_address" : ""}; never say you'll check.`,
    "triage_call: their words, severity (routine, urgent or emergency) for what's happening now (past or fixed: routine unless back), short reason.",
    `${["book_slot", "triage_call", ...(findAddress ? ["find_address"] : [])].filter((name) => tools.has(name)).join(", ")}: no words before; speak once the result is back.${tools.has("save_intake") ? " save_intake goes with your goodbye line; after its result, call hangup with no words." : ""}`,
  ];

  // Three short examples, made-up: a routine close, an urgent call that re-asks the address after a name, a gas call.
  const examples = `# Examples (made-up)
${canBook ? `Caller: Tomorrow morning works.
Otto: Does nine tomorrow morning work?
Caller: Yes.
Otto: (book_slot: pending) I've put in the request for nine tomorrow, and ${owner} will call you to confirm the time. Anything else for ${owner}?` : `Caller: Can you come tomorrow?
Otto: I can't set the time on this call, ${owner} will call you to confirm the time. Anything else for ${owner}?`}
Caller: Do you do water heaters too?
Otto: ${Owner} can go over that when they call, so that's the slow drip${steps.askAddress ? " at Birch Lane in Lakeview" : ""}${canBook ? ", tomorrow at nine" : ""}. Thanks for calling, bye now. (calls hangup)
Caller (after the goodbye): Wait, it's ${steps.askAddress ? "forty-four Birch Lane" : "Sam, not Dan"}.
Otto: ${steps.askAddress ? "Forty-four Birch Lane" : "Sam"}, got it. Bye now. (calls hangup)

Caller: Water's pouring through the ceiling.
Otto: (triage_call: urgent) <its tip>. ${steps.askAddress ? "What's the street address and town?" : "Where are you?"}
Caller: ${steps.askAddress ? "Twenty Maple Road in Lakeview." : "Off Maple Road in Lakeview."}
Otto: That's ${steps.askAddress ? "twenty Maple Road" : "off Maple Road"} in Lakeview, right?
Caller: Yes.
Otto: Is this number the best one to reach you?
Caller: Yes.
Otto: ${Owner} will call you as soon as possible. Thanks for calling, bye now. (calls hangup)`;

  const factLines = [
    ...liveFacts(config),
    priceLabels ? `Price labels for get_approved_answer: ${priceLabels}.` : "",
    topics ? `Answer topics for get_approved_answer: ${topics}.` : "",
    `Today is ${context.localDate}, ${context.localTime} (${context.timezone}). Caller ID: ${callerId}; never say it.`,
    context.callAccess === "allowed" ? "" : "This line can't take this call: after the greeting, say goodbye and nothing else.",
  ].filter(Boolean);

  let text = `# You are Otto
You answer the phone for ${shop}, a small ${liveTradeWords(config)} shop. ${owner === "the owner" ? 'Call the owner "the owner", never he or she.' : `The owner is ${owner}: never he or she.`}

# Rules (hardest first)
${rules.map((item, index) => `${index + 1}. ${item}`).join("\n")}

# Find out (any order)
${find.map((item, index) => `${index + 1}. ${item}`).join("\n")}

# Urgent and gas
${urgent.map((item) => `- ${item}`).join("\n")}

# Other moments
${moments.map((item) => `- ${item}`).join("\n")}

# Tools
${tooling.map((item) => `- ${item}`).join("\n")}

${examples}

# Before every reply, check
1. "Bye" anywhere in this reply, or said goodbye already? Then call hangup in this same reply, every time, and book nothing. Only exception: rule 1's new hazard; ask for what's missing first, with no goodbye.
2. Asked "Anything else" already? Never again, in any words.

# Facts
${factLines.join(" ")}`;
  const towns = facts.towns.map((town) => town.replace(/[{}"\n]/g, " ").trim()).filter(Boolean);
  if (area) {
    text += towns.length
      ? `\n\n# The shop's towns\n${towns.join("; ")}.`
      : `\n\n# The shop's towns\nNot set: never say whether an address is covered; "${Owner} will check and call you back."`;
  }
  if (steps.offerTimes) {
    text += facts.openTimes
      ? `\n\n# Open times (say them in words)\n${facts.openTimes.spoken}\nslot_start for book_slot only, never said: ${facts.openTimes.starts.join("; ")}`
      : "\n\n# Open times\nNone can be offered on this call.";
  }
  return text;
}
