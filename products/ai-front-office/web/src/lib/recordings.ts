/** The fields of ApiRecordings these read (kept import-free so the server's tests can load this file). */
type ApiRecordings = { available: boolean; on: boolean }

/**
 * Settings › Call recordings: shown while the add-on is sold for the shop's tier, and always while recording is on
 * (so it can be turned off even when no price is set for the tier any more).
 */
export function recordingsCardShown<T extends ApiRecordings>(recordings: T | undefined): recordings is T {
  return Boolean(recordings && (recordings.available || recordings.on))
}

/** Off always works; On only where it's sold. */
export function recordingsSwitchDisabled(recordings: ApiRecordings, busy: boolean): boolean {
  return busy || (!recordings.on && !recordings.available)
}
