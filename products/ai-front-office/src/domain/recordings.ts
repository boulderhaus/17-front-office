import type { BusinessConfig } from "./models.js";
import type { PlanId } from "./plans.js";

/**
 * Call recordings, a paid add-on (Dec 2): one monthly price on every plan (STRIPE_PRICE_ID_RECORDINGS; the amount
 * shown is read from that Stripe price), off until the owner turns it on in Settings. On: every call is recorded (both
 * sides) and the greeting says "calls are recorded" (see greetingWithNotice). Off: nothing is recorded and the
 * greeting is exactly the shop's own. Recordings are kept RECORDING_KEEP_DAYS days.
 */
/**
 * What the add-on costs a month by plan tier (Brock, Dec 2: $20 Solo, $40 Team, $60 Fleet), shown only when the
 * tier's Stripe price can't be read. Legacy Pro (never sold) is billed and shown at Solo's.
 */
export const RECORDINGS_DEFAULT_CENTS: Readonly<Record<PlanId, number>> = { solo: 2_000, pro: 2_000, team: 4_000, fleet: 6_000 };

/**
 * Each tier's Stripe price: STRIPE_PRICE_ID_RECORDINGS_SOLO / _TEAM / _FLEET. The single STRIPE_PRICE_ID_RECORDINGS
 * (the first, flat $20 one) still counts as Solo's. Pro follows Solo. A tier without a price isn't sold.
 */
export function recordingsPriceIds(env: { STRIPE_PRICE_ID_RECORDINGS?: string | undefined; STRIPE_PRICE_ID_RECORDINGS_SOLO?: string | undefined; STRIPE_PRICE_ID_RECORDINGS_TEAM?: string | undefined; STRIPE_PRICE_ID_RECORDINGS_FLEET?: string | undefined }): Partial<Record<PlanId, string>> {
  const solo = env.STRIPE_PRICE_ID_RECORDINGS_SOLO ?? env.STRIPE_PRICE_ID_RECORDINGS;
  const prices: Partial<Record<PlanId, string>> = {};
  if (solo) { prices.solo = solo; prices.pro = solo; }
  if (env.STRIPE_PRICE_ID_RECORDINGS_TEAM) prices.team = env.STRIPE_PRICE_ID_RECORDINGS_TEAM;
  if (env.STRIPE_PRICE_ID_RECORDINGS_FLEET) prices.fleet = env.STRIPE_PRICE_ID_RECORDINGS_FLEET;
  return prices;
}
export const RECORDING_KEEP_DAYS = 90;
/** A recording due for deletion is looked at again this soon (it may land after the call, or a delete may fail). */
export const RECORDING_RECHECK_MS = 15 * 60_000;
/** Telnyx can finish a recording after the call: "none left" counts only this long after the call ended. */
export const RECORDING_SETTLE_MS = 60 * 60_000;
/** A call registered before it ends is taken to last at most this long (calls are cut at seven minutes). */
export const RECORDING_CALL_SPAN_MS = 30 * 60_000;
/** The fewest words (Brock, Dec 2), said inside the greeting. */
export const RECORDING_NOTICE_WORDS = "calls are recorded";

/** True only when the owner turned recordings on (and pays for them). Never for a shop that hasn't. */
export function callRecordingOn(config: Pick<BusinessConfig, "callRecordings">): boolean {
  return config.callRecordings === true;
}

/**
 * The greeting as the caller hears it. Recordings on: "calls are recorded" goes right after the shop's name, inside
 * the greeting ("Thanks for calling Suncoast Plumbing, calls are recorded, this is Otto. How can I help?"), so it is
 * said before anything else is asked. A greeting that doesn't name the shop starts with "Calls are recorded." Off:
 * the text exactly as given.
 */
export function greetingWithNotice(config: Pick<BusinessConfig, "callRecordings" | "businessName"> & Partial<Pick<BusinessConfig, "callRecordingsSyncPending">>, greeting: string): string {
  // Also while a change to the switch isn't confirmed by the voice assistant yet: never record without saying so.
  if (!callRecordingOn(config) && config.callRecordingsSyncPending !== true) return greeting;
  const text = greeting.trim();
  const name = config.businessName.trim();
  const at = name ? text.indexOf(name) : -1;
  if (at < 0) return `Calls are recorded. ${text}`.trim();
  const end = at + name.length;
  const rest = text.slice(end).replace(/^\s+/, "");
  // "Name, this is Otto." → "Name, calls are recorded, this is Otto."; "Name. How can I help?" → "Name, calls are
  // recorded. How can I help?"; the name last → "Name, calls are recorded."
  const after = rest.startsWith(",") ? `,${rest.slice(1).replace(/^\s*/, " ")}`
    : /^[.!?]/.test(rest) ? rest
      : rest ? `. ${rest}` : ".";
  return `${text.slice(0, end)}, ${RECORDING_NOTICE_WORDS}${after}`;
}
