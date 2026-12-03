import type { ChaseMode } from "../domain/chase.js";
import type { BusinessConfig } from "../domain/models.js";
import { leanTools } from "./lean-voice.js";

/**
 * Chase: the prompt and tools for Otto's call back to a missed caller. Built on the shop's own lean prompt (the
 * incoming-call prompt from voice/lab-s2s.ts, with its facts, turn rules, safety and examples), turned around for a
 * return call: Otto is calling them, it already said the opening, and the owner's choice of what the call is for
 * (domain/chase.ts ChaseMode) sets the goals.
 *
 * - intake ("Get their details for me"): the same intake as an incoming call; no times offered, nothing booked.
 * - book ("Book a time if the calendar's open"): the intake plus the open times and book_slot, when the calendar has
 *   times (else the intake, and the owner calls to set a time).
 * - notify ("Just let them know I'll call back"): only that the owner got their call and will call back.
 */

/** The webhook tools each kind of chase call keeps (only where the shop's own lean tools have them), plus hang-up. */
export const CHASE_WEBHOOK_TOOLS: Record<ChaseMode, readonly string[]> = {
  // find_address: as on an incoming call, for a shop that asks for an address (a landmark or a partial address).
  intake: ["triage_call", "get_approved_answer", "find_address", "save_intake"],
  book: ["book_slot", "triage_call", "get_approved_answer", "find_address", "save_intake"],
  notify: ["triage_call", "save_intake"],
};

/** The tools a chase call runs with: the shop's own (same webhooks and auth), only those this kind of call needs. */
export function chaseTools(config: BusinessConfig, publicBaseUrl: string, mode: ChaseMode): Array<Record<string, unknown>> {
  const wanted = CHASE_WEBHOOK_TOOLS[mode];
  return leanTools(config, publicBaseUrl).filter((tool) => tool.type === "hangup"
    || (tool.type === "webhook" && wanted.includes(String((tool.webhook as { name?: string })?.name))));
}

export function chaseToolNames(config: BusinessConfig, publicBaseUrl: string, mode: ChaseMode): string[] {
  return chaseTools(config, publicBaseUrl, mode).flatMap((tool) => tool.type === "webhook" ? [String((tool.webhook as { name?: string }).name)] : []);
}

function clean(value: string): string {
  return value.replace(/[{}"\n<>]/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * The chase call's whole prompt: `base` is the shop's incoming-call lean prompt for this call (built with these
 * tools, and with the open times only for "book"). Its role line, callback question and goodbye are turned around for
 * a return call, a "This call" section right after the role says what happened and what to do, and "notify" drops
 * the incoming-call find-out list for its one goal. Each change only applies where the lean prompt has that line, so
 * a rewritten lean prompt still gets the "This call" section first.
 */
export function buildChasePrompt(base: string, input: { shop: string; owner: string | null; opening: string; mode: ChaseMode; openTimes: boolean }): string {
  const shop = clean(input.shop) || "the shop";
  const owner = clean(input.owner ?? "") || "the owner";
  let text = base
    .replace(/You (?:are Otto, )?answer(?:ing)? the phone (?:at|for) ([^,.\n]+)/, "You are calling back for $1")
    .replace(/^(\d+\.) Whether (?:the number they're calling from|this number) is the best one[^\n]*$/m, "$1 You called them on this number, so it's the best one unless they say otherwise. Never read it out.")
    .replace(/^- callback: .*$/m, "- callback: you called them on this number, so it's the best one unless they say otherwise (never read it out)")
    .replaceAll("Thanks for calling, bye now.", "Thanks, bye now.")
    // The echo rule: on a call back the echo is Otto's own opening, never "Thanks for calling".
    .replaceAll('your own greeting back ("Thanks for calling")', "your own opening line back");
  const goal = input.mode === "notify"
    ? `Only let them know ${owner} got their call and will call them back soon. If they offer it, take in a few words what it's about and their first name. Don't ask for an address, don't offer or book a time, and keep it short. Then save_intake with what you have, say goodbye and hang up.`
    : input.mode === "book" && input.openTimes
      ? `Take down what they need, the same way as on an incoming call (below). If they want someone to come out, offer two of the open times below and book the one they pick.`
      : `Take down what they need, the same way as on an incoming call (below). Don't offer or book a time: say ${owner} will call them to set it up.`;
  const thisCall = `# This call: you are calling them back
You are calling back someone who called ${shop} a little while ago and didn't get through: the call dropped, or ended before they could say what they needed. This is a return call for ${shop}, never a sales call. You already opened with: "${clean(input.opening)}" Don't say it again.
- What to do: ${goal}
- If they say they didn't call, it's a wrong number, or now isn't a good time: say sorry for the bother in one short line, say goodbye and hang up.
- If they ask not to be called again: say you won't call again, say goodbye and hang up.
- If it's sorted already or they found someone: say glad it's sorted, say goodbye and hang up.
- If it sounds like voicemail or a recording: hang up without leaving a message.
- If they ask why you're calling: they called ${shop} a little while ago and you're making sure they get help.`;
  // Right after the role (the prompt's first section), so it is read before everything else.
  const second = text.indexOf("\n# ", 1);
  text = text.startsWith("# ") && second > 0 ? `${text.slice(0, second)}\n\n${thisCall}\n${text.slice(second)}` : `${thisCall}\n\n${text}`;
  if (input.mode === "notify") {
    // The incoming-call find-out list and booking steps would pull the call long: notify keeps only its one goal.
    text = text.replace(/\n# (?:What to find out|Find out|Goals, not a script)[^\n]*\n[\s\S]*?(?=\n# )/, "\n").replace(/\n# Booking\n[\s\S]*?(?=\n# )/, "\n");
  }
  return text.replace(/\n{3,}/g, "\n\n");
}
