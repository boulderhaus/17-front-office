/**
 * The call page's recording (walk 12: the player said "Error"): the server's answer to a 1-byte request for it.
 * 200 or 206 plays; anything else (none yet, gone, can't be fetched, recordings off) is "No recording for this call".
 */
export function recordingState(status: number): "ready" | "none" {
  return status === 200 || status === 206 ? "ready" : "none"
}

/**
 * Say it (Names and words) where this device can't record: in the phone app it isn't "this browser" (walk 12-03).
 */
export function cantRecordLine(inApp: boolean): string {
  return inApp ? "This phone can’t record here. Type how it sounds." : "This browser can’t record. Type how it sounds."
}

/**
 * Whether Say it may ask for the microphone. Never inside the iOS app: its Info.plist has no microphone usage
 * string (Grok done-done audit P1-2, 12-05), so the owner types how the word sounds there.
 */
export function canRecordHere(device: { inApp: boolean; getUserMedia: boolean; mediaRecorder: boolean }): boolean {
  return !device.inApp && device.getUserMedia && device.mediaRecorder
}
