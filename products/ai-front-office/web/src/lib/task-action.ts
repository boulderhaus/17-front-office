/**
 * Done, Later and Undo for a caller's follow-up: the save, the panel move and the toast, in one fixed order.
 * Pure (no React, no fetch): the page hands in how to post, reload and toast, so the order is tested with fakes.
 */

export type TaskAction = "complete" | "reopen" | "snooze"

/**
 * What Done meant (walk 11-30): with complete, the outcome (and the visit time with Booked); with snooze, either
 * `minutes` (a quick pick) or `until` (a time the owner chose). None: a plain Done, as before.
 */
export interface TaskOptions { outcome?: CloseOutcome; bookedFor?: string; until?: string }

/** What closes a follow-up (the same ids as lib/outcome; this file stays import-free so tests load it directly). */
export type CloseOutcome = "booked" | "handled" | "declined" | "spam"

const CLOSE_TOAST: Record<CloseOutcome, string> = { booked: "Marked booked.", handled: "Marked handled.", declined: "Marked not a fit.", spam: "Marked spam." }

/**
 * The toast after Done: what was saved ("Marked done." for a plain Done) and where the call went, as Later's says
 * "Moved to Waiting." (walk 12-03). Booked with a visit still ahead, or no time yet, is under Booked in Jobs; every
 * other close (a visit already past included) is under Done (lib/jobs jobColumns).
 */
export function closeToast(outcome: CloseOutcome | undefined, bookedFor?: string, nowMs: number = Date.now()): string {
  const said = outcome ? CLOSE_TOAST[outcome] : "Marked done."
  const booked = outcome === "booked" && (!bookedFor || !(Date.parse(bookedFor) < nowMs))
  return `${said} ${booked ? "Moved to Booked in Jobs." : "Moved to Done in Jobs."}`
}

/**
 * Where the open call goes when a follow-up changes: `leave` runs once Done or Later saves (the panel moves on
 * before the list refreshes), `back` once Undo has reopened it (the panel returns to it), and `settle` once the
 * list has refreshed (the lit row is brought into sight if it isn't).
 */
export interface TaskMoves { leave?: () => void; back?: () => void; settle?: () => void }

export interface TaskToast {
  success: (message: string, options: { duration: number; action: { label: string; onClick: () => void } }) => void
  message: (message: string) => void
  error: (message: string) => void
}

/** One save at a time, and nothing in the moment right after one: a double-click's second half is dropped. */
export interface TaskGate { enter: () => boolean; leave: () => void }

export interface TaskDeps {
  post: (callId: string, action: TaskAction, minutes?: number, options?: TaskOptions) => Promise<unknown>
  reload: () => Promise<unknown>
  toast: TaskToast
  gate: TaskGate
}

/** 5 seconds: long enough to read "Marked done." and reach Undo, short enough not to sit in the way (walk 12-03). */
export const UNDO_MS = 5000

/** A click this soon after a save is the second half of a double-click, not a new decision about the next caller. */
export const QUIET_MS = 400

export function createTaskGate(now: () => number = Date.now, quietMs = QUIET_MS): TaskGate {
  let busy = false
  let quietUntil = 0
  return {
    enter: () => {
      if (busy || now() < quietUntil) return false
      busy = true
      return true
    },
    leave: () => {
      busy = false
      quietUntil = now() + quietMs
    },
  }
}

/**
 * Save, then move: Done and Later move the panel on (leave) before the list reloads, so it never shows the finished
 * call; Undo reloads first, then returns the panel to the call (back). Nothing moves when the save fails.
 * Resolves true when the save went through, false when it failed or was dropped by the gate.
 */
export async function runTaskAction(deps: TaskDeps, callId: string, action: TaskAction, minutes?: number, moves: TaskMoves = {}, options: TaskOptions = {}): Promise<boolean> {
  if (!deps.gate.enter()) return false
  try {
    await deps.post(callId, action, minutes, options)
    if (action !== "reopen") moves.leave?.()
    await deps.reload()
    if (action === "reopen") moves.back?.()
    moves.settle?.()
    if (action === "complete") {
      const undo: TaskMoves = { ...(moves.back ? { back: moves.back } : {}), ...(moves.settle ? { settle: moves.settle } : {}) }
      deps.toast.success(closeToast(options.outcome, options.bookedFor), { duration: UNDO_MS, action: { label: "Undo", onClick: () => void runTaskAction(deps, callId, "reopen", undefined, undo) } })
    } else if (action === "snooze") {
      deps.toast.message("Moved to Waiting.")
    }
    return true
  } catch (error) {
    deps.toast.error(error instanceof Error ? error.message : "That didn’t save. Please try again.")
    return false
  } finally {
    deps.gate.leave()
  }
}

/**
 * Done and Later on one caller's job (walk 11-26): the caller's other open calls (`others`) change first, each on its
 * own, and the job's call last. A sibling that fails to save just stays open and shows as its own job after the
 * reload; only the job's own save decides success, so a retry never trips on a half-done job (Done and Later are safe
 * to repeat). Undo reopens exactly the calls that Done closed with it; `closedWith` remembers them until then.
 */
export function groupedPost(one: (callId: string, action: TaskAction, minutes?: number, options?: TaskOptions) => Promise<unknown>, othersOf: (callId: string) => string[], closedWith: Map<string, string[]>) {
  return async (callId: string, action: TaskAction, minutes?: number, options: TaskOptions = {}): Promise<unknown> => {
    const others = action === "reopen" ? closedWith.get(callId) ?? [] : othersOf(callId)
    // A booking is one visit: the caller's earlier calls close as a plain Done, so the job isn't on the calendar twice.
    const sibling: TaskOptions = options.outcome === "booked" ? {} : options
    await Promise.allSettled(others.map((other) => one(other, action, minutes, sibling)))
    const result = await one(callId, action, minutes, options)
    if (action === "complete") closedWith.set(callId, others)
    else closedWith.delete(callId)
    return result
  }
}
