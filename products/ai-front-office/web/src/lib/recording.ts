/**
 * The call page's recording (walk 12: the player said "Error"): the server's answer to a 1-byte request for it.
 * 200 or 206 plays; anything else (none yet, gone, can't be fetched, recordings off) is "No recording for this call".
 */
export function recordingState(status: number): "ready" | "none" {
  return status === 200 || status === 206 ? "ready" : "none"
}
