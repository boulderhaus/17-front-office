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

/** How often an idle offline page checks whether Call Otto answers again. */
export const PROBE_EVERY_MS = 12_000

/**
 * While offline, a cheap GET (`probe`) runs every PROBE_EVERY_MS and when the browser says it is back online, so the
 * banner clears on an idle page too (review on #187). The first answer clears it and stops the probing. Timers and
 * the online event are passed in, so this stays testable without a browser.
 */
export interface ConnectionDeps {
  probe: () => Promise<boolean>
  every?: (run: () => void, ms: number) => () => void
  onOnline?: (run: () => void) => () => void
}

export function createConnection(deps: ConnectionDeps | null = null) {
  let offline = false
  let probing = false
  let cancels: Array<() => void> = []
  const listeners = new Set<Listener>()
  const stop = () => {
    for (const cancel of cancels) cancel()
    cancels = []
  }
  const start = () => {
    if (!deps) return
    stop()
    if (deps.every) cancels.push(deps.every(() => void check(), PROBE_EVERY_MS))
    if (deps.onOnline) cancels.push(deps.onOnline(() => void check()))
  }
  const set = (next: boolean) => {
    if (next === offline) return
    offline = next
    if (offline) start()
    else stop()
    for (const listener of listeners) listener(offline)
  }
  async function check(): Promise<void> {
    if (!deps || probing || !offline) return
    probing = true
    try {
      if (await deps.probe()) set(false)
    } catch {
      // Still no answer: the banner stays and the next tick tries again.
    } finally {
      probing = false
    }
  }
  return {
    isOffline: () => offline,
    /** A request got an answer (any status): we can reach the server. */
    reached: () => set(false),
    /** A request got no answer at all (fetch threw: no network, server down, DNS). */
    failed: () => set(true),
    /** Ask now; the probe's timer and the browser's online event do the same. */
    check,
    subscribe(listener: Listener): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** fetch rejects (TypeError "Failed to fetch", "Load failed", "NetworkError…") only when no answer came back. */
export function isNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof Error && /failed to fetch|load failed|networkerror|network request failed/i.test(error.message))
}
