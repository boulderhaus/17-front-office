/**
 * What a callback task's "Resolve: flag, flag" means for the owner, the most useful first. A flag not listed reads
 * "Check the details and call back". Never the flag itself: on a real call (walk 12) the stored reason was
 * "Resolve: system_write_not_verified".
 */
const FLAG_WORDS: ReadonlyArray<[flag: string, words: string]> = [
  ["outside_service_area", "Confirm you cover their area"],
  ["system_write_not_verified", "Confirm their appointment time"],
  ["customer_confirmation_not_queued", "Confirm their appointment time"],
  ["diagnostic_fee_not_accepted", "Go over the visit fee"],
  ["callback_number_invalid", "Check their number and call back"],
  ["service_address_missing", "Get their address and call back"],
  ["problem_description_missing", "Ask what they need"],
];

/**
 * Why a callback task exists, in the owner's words. Tasks store an internal reason
 * ("Urgent life_safety call", "Resolve: call_ended_without_final_provider_payload"); owners see this.
 */
export function ownerTaskReason(reason: string): string {
  const text = reason.trim();
  if (/^urgent life_safety call$/i.test(text)) return "Emergency: call back now";
  if (/^urgent (?:urgent )?call$/i.test(text)) return "Urgent: call back soon";
  if (/^caller requested a human$/i.test(text)) return "Asked to talk to you";
  if (/^confirm requested appointment$/i.test(text)) return "Confirm their appointment";
  if (/^confirm requested service$/i.test(text)) return "Call back about the job";
  if (/^provider call ended without a final payload$/i.test(text)) return "Call dropped: call them back";
  if (/^resolve:/i.test(text)) {
    const flags = new Set(text.replace(/^resolve:/i, "").split(",").map((flag) => flag.trim().toLowerCase()));
    return FLAG_WORDS.find(([flag]) => flags.has(flag))?.[1] ?? "Check the details and call back";
  }
  // Anything else that reads like a code (snake_case) never reaches the owner as written.
  if (/[a-z]_[a-z]/i.test(text)) return "Check the details and call back";
  return text;
}
