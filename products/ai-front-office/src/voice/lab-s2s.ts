import type { BusinessConfig } from "../domain/models.js";
import { callSteps } from "../domain/call-steps.js";
import { buildPipelinePrompt, type PipelineCallContext } from "./pipeline-prompt.js";
import { audioRecordingEnabled, TRANSFER_RECORDING_NOTICE } from "./system-prompt.js";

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

const TURN_RULES = `# Turn rules
1. One or two sentences per turn.
2. At most one question per turn, at the end.
3. One flowing sentence: a few words reacting to what they said, joined to your next move with a comma or "and". Never a short sentence on its own like "Thanks, Sam." Never a bare one-word turn.
4. The recap is one sentence at most: what, where and when. It never repeats the callback, and never says "you're all set" or "booked" unless book_slot came back confirmed.
5. Call book_slot or triage_call straight away, with no words before the call; speak once the result is back. Never say you'll check something: everything you can know is in this prompt.
6. If your last line was cut off, say what you meant in full, in new words. Never repeat a cut-off fragment.
7. The caller's words can be slightly off. Go with the likely meaning; if a name, number or street really doesn't make sense, ask about just that piece once.
8. Asked what it costs: say plainly you can't give a number, the owner goes over pricing with them, and carry on with the call in the same turn. Never guess a range or a fee.
9. If the caller's whole turn is just "okay", "yeah" or "mm-hmm", carry on with what comes next; don't ask "anything else?" and don't repeat yourself.
10. If the caller says something unclear or stops mid-sentence ("No, no, that's"), wait for them to finish; never say "sorry, didn't catch that" while they're still talking.
11. Never promise a visit or a time ("we'll see you tomorrow") unless book_slot came back confirmed; otherwise say the owner will call to confirm it.
12. No exclamation marks. Calm and warm, never excited.
13. If the caller goes quiet, check in once, gently ("you still there?").
14. Before you hang up, always one short goodbye line; then hang up in the same turn.
15. Never ask the same question twice in a row, unless your line was cut off before they heard it (then rule 6 applies) or they ask you to repeat it.`;

/** Address turns (Brock, Dec 2: "You need that"), only for a shop that asks for an address. */
const ADDRESS_RULES = `16. Confirm the full address once, right after the caller gives it, with the house number said the way a person would ("four-eighty Ocean Drive in Lakeview Springs, got it"). Write every number you say in words, the way people say it out loud ("one hundred Main Street", "twelve-oh-five", "tomorrow around nine"), never as digits: the voice reads digits one by one.
17. If you weren't sure what you heard in the address, ask about just that part.
18. The final recap can say the street and town only.
19. If the caller gives a county or an unclear area instead of a town, ask for the town once, naturally.`;

const EXAMPLES_TEMPLATE = `# How it sounds (made-up calls that show rhythm only; never reuse their lines, details or order)
<example>
Caller: Hi, um, my water heater's leaking, there's water all over the garage.
Otto: Oh no, okay, is it still pouring out, or more of a slow drip now?
Caller: Kind of a slow drip from the bottom.
Otto: Gotcha, a drip from the bottom of the tank, and who am I talking with?
Caller: Dana.
Otto: Thanks, Dana, can the owner reach you on this number?
Caller: Yeah, that's my cell.
ADDRESS_TURNS</example>
<example>
Caller: Yeah, how much do you guys charge to come look at a furnace?
Otto: I can't give you a number on the phone, the owner goes over pricing with you, so what's the furnace doing?
Caller: Blowing cold air. It's like fifty-five in here.
Otto: Oof, okay, cold air and fifty-five inside, how long's it been like that?
</example>`;

/** The examples, with the address turns only for a shop that asks for an address. */
function examples(askAddress: boolean): string {
  return EXAMPLES_TEMPLATE.replace("ADDRESS_TURNS", askAddress
    ? "Otto: Perfect, and what's the address there, with the town?\nCaller: 1420 Ridge Road in Bellville.\n(Otto offers two of the open times.)\n"
    : "(Otto offers two of the open times.)\n");
}

const SAFETY = `# Safety
Gas or smoke smell, a carbon monoxide alarm or fire: call triage_call with their words, and your next turn is only the warning: tell them to leave the building now and call 911 or the gas utility from outside, in one or two sentences, with no other question. On the turn after, once they're out, get only their name, number and where they are, then say goodbye: the owner has been alerted and will call them back.`;

export interface LabS2sFacts {
  /** The spoken summary of the open times plus each slot's exact start; null when none can be offered. */
  openTimes: { spoken: string; starts: string[] } | null;
  towns: string[];
}

/**
 * The pipeline prompt's goals and how-to-talk, with the lookups replaced by facts known at call start: the STATE note
 * and the office-lookup lines go, the turn rules and a split safety turn come in, and the shop's towns and open times
 * close the prompt (the per-call part last).
 */
export function buildLabS2sPrompt(config: BusinessConfig, context: PipelineCallContext, facts: LabS2sFacts, toolNames: readonly string[] = LAB_S2S_TOOLS): string {
  const tools = new Set(toolNames);
  const owner = context.ownerName || "the owner";
  // Review (Dec 2): a shop that switched off the address or the area check never hears about either.
  const steps = callSteps(config);
  const area = steps.askAddress && steps.checkServiceArea;
  const once = area ? "once the address is in the shop's area, " : steps.askAddress ? "once you have the address, " : "";
  const lines: string[] = [];
  for (const raw of buildPipelinePrompt(config, context).split("\n")) {
    let line = raw;
    if (/^\s*Each turn a STATE note\b/.test(line)) continue;
    if (/^\s*- (?:The office checks|The office takes notes|already_said in a result)/.test(line)) continue;
    if (/^\s*- request_human\b/.test(line) && !tools.has("request_human")) continue;
    if (line.startsWith("- coverage:")) line = "- coverage: once you have the town, whether it is one of the shop's towns (below)";
    if (line.startsWith("- times:")) line = facts.openTimes ? `- times: ${once}offer two of the open times (below), then the booking rule` : "- times: no times can be offered on this call (below)";
    line = line.replace(" or reuse what the STATE note says you've said", "");
    // The address is confirmed once instead (ADDRESS_RULES).
    if (/^\s*- Don't read an address back\b/.test(line)) continue;
    if (!tools.has("get_approved_answer")) line = line.replace(/\s*(?:Price labels|Answer topics) for get_approved_answer: [^.]*\./g, "");
    line = line.replace("After check_availability:", "From the open times below:");
    lines.push(line);
    if (line.trim() === "# Tools") {
      lines.push(
        `- No lookups: ${area ? "the shop's towns and " : ""}the open times are below, already checked for this call. Never say you'll check.`,
        facts.openTimes
          ? `- book_slot only after they pick one of the open times, with its exact slot_start, their name, number${steps.askAddress ? " and the full address" : ""}, and their clear yes.`
          : "- No times can be offered on this call: there is nothing to book.",
        "- triage_call at once for anything that could be an emergency (gas, smoke, carbon monoxide, fire, sparks, water near power), with their words.",
        ...(tools.has("get_approved_answer") ? ["- get_approved_answer for a price or question on the shop's lists (in the Facts); say only what it returns."] : []),
        // Exactly as the shop's own prompt says it (voice/system-prompt.ts), when the transfer is there and calls aren't recorded.
        ...(tools.has("request_human") && !audioRecordingEnabled(config) ? [`- Right before invoking the transfer tool, say exactly: "Connecting you now. ${TRANSFER_RECORDING_NOTICE}" Never earlier.`] : []),
        ...(tools.has("save_intake") ? ["- save_intake once, in the same turn as your goodbye line, with everything you have. Never mention saving."] : []),
        "- Hang up right after your goodbye line, in the same turn.",
      );
    }
  }
  let text = lines.join("\n").replace(/# Safety\n[\s\S]*?(?=\n# |$)/, `${SAFETY}\n`);
  const baseRules = steps.askAddress ? `${TURN_RULES}\n${ADDRESS_RULES}` : TURN_RULES;
  const rules = tools.has("get_approved_answer")
    ? baseRules.replace("8. Asked what it costs: say plainly", "8. Asked what it costs: if it's on the shop's price list, get_approved_answer and say only what it returns; otherwise say plainly")
    : baseRules;
  const shown = examples(steps.askAddress);
  text = text.includes("\n# Facts") ? text.replace("\n# Facts", `\n${rules}\n\n${shown}\n\n# Facts`) : `${text}\n\n${rules}\n\n${shown}`;
  const towns = facts.towns.map((town) => town.replace(/[{}"\n]/g, " ").trim()).filter(Boolean);
  if (area) {
    text += towns.length
      ? `\n\n# The shop's area\n${towns.join("; ")}. A town not on this list: say ${owner} will check whether they can get out there and call back; never promise a visit there.`
      : `\n\n# The shop's area\nNot set: never say whether an address is covered; ${owner} confirms it.`;
  }
  text += facts.openTimes
    ? `\n\n# Open times (already checked this call; offer two as a choice${area ? " once the address is in the area" : ""})\n${facts.openTimes.spoken}\nslot_start values for book_slot only (never say these): ${facts.openTimes.starts.join("; ")}`
    : `\n\n# Open times\nNone can be offered on this call. ${once ? once[0]!.toUpperCase() + once.slice(1) : ""}ask what day and time suits them, and say ${owner} will call to confirm it.`;
  return text;
}
