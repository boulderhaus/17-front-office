import type { BusinessConfig } from "./models.js";

/**
 * Call recordings, a paid add-on (Dec 2): $20 a month on every plan, off until the owner turns it on in Settings.
 * On: every call is recorded (both sides) and the caller hears RECORDING_GREETING_NOTICE before anything else. Off:
 * nothing is recorded and the greeting is exactly the shop's own. Recordings are kept RECORDING_KEEP_DAYS days.
 */
export const RECORDINGS_PRICE_CENTS = 2_000;
export const RECORDING_KEEP_DAYS = 90;
export const RECORDING_GREETING_NOTICE = "This call may be recorded.";

/** True only when the owner turned recordings on (and pays for them). Never for a shop that hasn't. */
export function callRecordingOn(config: Pick<BusinessConfig, "callRecordings">): boolean {
  return config.callRecordings === true;
}

/** The greeting as the caller hears it: the notice first when recordings are on, else the text unchanged. */
export function greetingWithNotice(config: Pick<BusinessConfig, "callRecordings">, greeting: string): string {
  return callRecordingOn(config) ? `${RECORDING_GREETING_NOTICE} ${greeting}`.trim() : greeting;
}
