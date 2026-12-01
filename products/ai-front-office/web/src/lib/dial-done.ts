/**
 * "I dialed it": the page can't see the iPhone's gray carrier box, but it can see the owner copy (or open) a code,
 * leave for the Phone app and come back. Then the dial step shows done (a green check, the same as every done step,
 * with "Dial it again") until a test finishes after it, and the next thing is the test. Kept for the browser
 * session. Pure, no imports, so the server tests check it too.
 */
export interface DialedMark {
  /** Which code was dialed on which business number (dialKey). */
  key: string
  /** The latest test's start time when the owner came back: a test that finished after it decides again. */
  checkAt: string | null
}

export const DIALED_STORAGE_KEY = "otto.dialed"

/** One key per business number and code; the iPhone's Call Forwarding switch is its own key. */
export function dialKey(input: { number: string | null; code: string | null; viaSwitch?: boolean }): string | null {
  if (!input.number || !input.code) return null
  return `${input.number}|${input.viaSwitch ? "switch:" : ""}${input.code}`
}

/**
 * The dial step reads as done: the owner came back after copying this same code, and no test has finished since
 * (one running now counts as after the dial). A failed test after it opens the code again.
 */
export function dialStepDone(input: { mark: DialedMark | null; key: string | null; checkAt: string | null; checking: boolean }): boolean {
  if (!input.mark || !input.key || input.mark.key !== input.key) return false
  return input.checking || input.mark.checkAt === input.checkAt
}

/** The mark this session saved, or null (no storage, a private window, or something else stored there). */
export function readDialedMark(storage: Pick<Storage, "getItem"> | null | undefined): DialedMark | null {
  try {
    const raw = storage?.getItem(DIALED_STORAGE_KEY)
    if (!raw) return null
    const value = JSON.parse(raw) as Partial<DialedMark>
    return typeof value.key === "string" && (value.checkAt === null || typeof value.checkAt === "string") ? { key: value.key, checkAt: value.checkAt } : null
  } catch {
    return null
  }
}

export function writeDialedMark(storage: Pick<Storage, "setItem" | "removeItem"> | null | undefined, mark: DialedMark | null): void {
  try {
    if (mark) storage?.setItem(DIALED_STORAGE_KEY, JSON.stringify(mark))
    else storage?.removeItem(DIALED_STORAGE_KEY)
  } catch {
    // Storage blocked: the step still shows done for this visit.
  }
}

/**
 * Setup's top counter: Your shop · Your card · Forward and test (walk 11-30: "Three steps to go live", not four).
 * Dialing the code and the test call are one step, so the counter never moves while the owner scrolls between them.
 */
export const SETUP_STEPS = ["Your shop", "Your card", "Forward and test"] as const

/**
 * A passed test counts as proof only for today's choice. After the owner changes how calls are answered there is a
 * new code to dial, so the old pass never shows a done check on "Test it" (walk 11-30: a green check next to "After
 * both codes, test again").
 */
export function testProven(input: { status: string; changing: boolean }): boolean {
  return input.status === "passed" && !input.changing
}

/**
 * The Calls page's "Finish setup" card: which of the three steps are done. Forward and test is done only once a test
 * proved today's choice; a changed answer choice has a new code to dial, so it is open again (walk 11-30: "Finish
 * setup. 4 of 4 done" after a change).
 */
export function setupCardSteps(input: { paid: boolean; confirmed: boolean; checkStatus: string; changing: boolean }): Array<{ done: boolean; label: string }> {
  const proven = input.confirmed && !input.changing
  return [
    { done: true, label: SETUP_STEPS[0] },
    { done: input.paid, label: SETUP_STEPS[1] },
    { done: proven, label: SETUP_STEPS[2] },
  ]
}

/** The card's one line. With every step done it never counts "3 of 3 done" under "Finish setup": it names the last tap. */
export function setupCardLine(steps: Array<{ done: boolean; label: string }>): { count: string | null; words: string } {
  const next = steps.find((step) => !step.done)
  if (!next) return { count: null, words: "Forwarding works. One tap left to finish." }
  return { count: `${steps.filter((step) => step.done).length} of ${steps.length}`, words: ` done. Next: ${next.label.toLowerCase()}.` }
}
