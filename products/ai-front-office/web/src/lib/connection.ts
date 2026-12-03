/**
 * Can the app reach Call Otto? (walk 12-02: with the server down, Done showed the browser's own "Failed to fetch"
 * and nothing said the page was stale.) Every request through lib/api reports here: a request that never got an
 * answer marks the app offline, and the next answer of any kind clears it. Pure (no imports), so it is tested
 * without a browser.
 */

/** What an action says when the request never reached us. */
export const OFFLINE_MESSAGE = "Can’t reach Call Otto. Check your connection and try again."
/** The banner while requests are failing. */
export const OFFLINE_BANNER = "Can’t reach Call Otto right now. What you see may be out of date. We’ll keep trying."

type Listener = (offline: boolean) => void

export function createConnection() {
  let offline = false
  const listeners = new Set<Listener>()
  const set = (next: boolean) => {
    if (next === offline) return
    offline = next
    for (const listener of listeners) listener(offline)
  }
  return {
    isOffline: () => offline,
    /** A request got an answer (any status): we can reach the server. */
    reached: () => set(false),
    /** A request got no answer at all (fetch threw: no network, server down, DNS). */
    failed: () => set(true),
    subscribe(listener: Listener): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** The app's one connection state. */
export const connection = createConnection()

/** fetch rejects (TypeError "Failed to fetch", "Load failed", "NetworkError…") only when no answer came back. */
export function isNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof Error && /failed to fetch|load failed|networkerror|network request failed/i.test(error.message))
}
