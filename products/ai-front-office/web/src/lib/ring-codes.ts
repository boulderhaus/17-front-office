/**
 * "Ring my phone first" on a cell carrier is three typed codes (no answer, unreachable, busy). This keeps, for one
 * browser session, which code is ON SCREEN and, separately, which codes the owner MARKED typed. They are two things
 * (review 12-03, round 3): showing code 3 is not having typed it, so the test waits for all three marks, and the
 * "finish ring first" reminder shows while any is unmarked. Pure, no DOM, so the server tests check it.
 */
export interface RingSeq {
  /** The first code of the set these marks belong to: another code (a new number, the other form) starts over. */
  key: string
  /** Which code is on screen. */
  index: number
  /** Which codes the owner marked typed. */
  typed: number[]
}

export const RING_SEQ_STORAGE_KEY = "otto.ringCodes"

/** The saved sequence, or null. An older save had no marks: every code before the one on screen counts as typed. */
export function parseRingSeq(raw: string | null | undefined): RingSeq | null {
  try {
    const value = JSON.parse(raw ?? "null") as { key?: unknown; index?: unknown; typed?: unknown } | null
    if (!value || typeof value.key !== "string" || typeof value.index !== "number" || !Number.isFinite(value.index) || value.index < 0) return null
    const index = Math.floor(value.index)
    const typed = Array.isArray(value.typed)
      ? value.typed.filter((item): item is number => typeof item === "number" && Number.isInteger(item) && item >= 0)
      : Array.from({ length: index }, (_, at) => at)
    return { key: value.key, index, typed: [...new Set(typed)].sort((left, right) => left - right) }
  } catch {
    return null
  }
}

export interface RingProgress {
  /** The code on screen. */
  index: number
  /** The codes marked typed, in order. */
  typed: number[]
  /** Every code is marked typed (true when there are no codes to type at all). */
  allTyped: boolean
  /** The first code not marked yet, or null. */
  firstUnmarked: number | null
}

/** Where the owner is in `codes`. Marks saved for another set of codes (a different first code) don't count. */
export function ringProgress(codes: readonly string[] | null | undefined, seq: RingSeq | null | undefined): RingProgress {
  if (!codes || codes.length === 0) return { index: 0, typed: [], allTyped: true, firstUnmarked: null }
  const mine = seq && seq.key === codes[0] ? seq : null
  const typed = mine ? mine.typed.filter((at) => at < codes.length) : []
  const firstUnmarked = codes.findIndex((_, at) => !typed.includes(at))
  return {
    index: mine ? Math.min(mine.index, codes.length - 1) : 0,
    typed,
    allTyped: firstUnmarked === -1,
    firstUnmarked: firstUnmarked === -1 ? null : firstUnmarked,
  }
}

/** "I typed it" on code `index`: marked, and the next unmarked code comes on screen (the same one when all are done). */
export function markTyped(codes: readonly string[], seq: RingSeq | null | undefined, index: number): RingSeq {
  const now = ringProgress(codes, seq)
  const typed = [...new Set([...now.typed, index])].filter((at) => at >= 0 && at < codes.length).sort((left, right) => left - right)
  const next = codes.findIndex((_, at) => at > index && !typed.includes(at))
  const first = codes.findIndex((_, at) => !typed.includes(at))
  return { key: codes[0]!, index: next !== -1 ? next : first !== -1 ? first : Math.min(Math.max(index, 0), codes.length - 1), typed }
}

/** Put code `index` on screen. Never marks anything. */
export function showCode(codes: readonly string[], seq: RingSeq | null | undefined, index: number): RingSeq {
  return { key: codes[0]!, index: Math.min(Math.max(index, 0), codes.length - 1), typed: ringProgress(codes, seq).typed }
}

/** After a clear (##002# wipes every rule on the line): code 1 on screen, nothing marked. */
export function resetRing(codes: readonly string[]): RingSeq {
  return { key: codes[0]!, index: 0, typed: [] }
}

/**
 * The test waits while a ring-first code is still unmarked. Never while the codes are hidden: a clear step is on
 * screen, or there are no more codes to offer (the help stage), so "Test again" always works there.
 */
export function testHeld(input: { codes: readonly string[] | null | undefined; allTyped: boolean; clearing: boolean; noCodes: boolean }): boolean {
  return Boolean(input.codes && input.codes.length > 0) && !input.clearing && !input.noCodes && !input.allTyped
}

/**
 * After a ring-first pass: the first code still to type, or null. The pass itself proves the first code (no answer)
 * is on, so only the others are asked for.
 */
export function finishReminder(codes: readonly string[] | null | undefined, typed: readonly number[]): number | null {
  if (!codes) return null
  const left = codes.findIndex((_, at) => at >= 1 && !typed.includes(at))
  return left === -1 ? null : left
}
