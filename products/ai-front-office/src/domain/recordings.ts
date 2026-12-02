import type { BusinessConfig } from "./models.js";

/**
 * Call recordings, a paid add-on (Dec 2): one monthly price on every plan (STRIPE_PRICE_ID_RECORDINGS; the amount
 * shown is read from that Stripe price), off until the owner turns it on in Settings. On: every call is recorded (both
 * sides) and the greeting says "calls are recorded" (see greetingWithNotice). Off: nothing is recorded and the
 * greeting is exactly the shop's own. Recordings are kept RECORDING_KEEP_DAYS days.
 */
/** Shown only when the Stripe price's amount can't be read. */
export const RECORDINGS_PRICE_CENTS = 2_000;
export const RECORDING_KEEP_DAYS = 90;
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
export function greetingWithNotice(config: Pick<BusinessConfig, "callRecordings" | "businessName">, greeting: string): string {
  if (!callRecordingOn(config)) return greeting;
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
