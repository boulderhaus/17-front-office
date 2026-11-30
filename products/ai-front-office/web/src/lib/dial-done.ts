/**
 * "I dialed it": the page can't see the iPhone's gray carrier box, but it can see the owner copy (or open) a code,
 * leave for the Phone app and come back. Then the dial step shows done (checked, grayed, "Dial it again") until a
 * test finishes after it, and the next step is the test. Kept for the browser session. Pure, no imports, so the
 * server tests check it too.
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
 * Setup's top counter: Your shop · Your card · Forward your calls · Test it. Forwarding is step 3 until the code is
 * dialed (or a test is running or passed); then the test is step 4.
 */
export const SETUP_STEPS = ["Your shop", "Your card", "Forward your calls", "Test it"] as const
export function forwardStage(input: { dialDone: boolean; checking: boolean; passed: boolean }): "dial" | "test" {
  return input.dialDone || input.checking || input.passed ? "test" : "dial"
}

/**
 * A passed test counts as proof only for today's choice. After the owner changes how calls are answered there is a
 * new code to dial, so the old pass never shows a done check on "Test it" (walk 11-30: a green check next to "After
 * both codes, test again").
 */
export function testProven(input: { status: string; changing: boolean }): boolean {
  return input.status === "passed" && !input.changing
}
