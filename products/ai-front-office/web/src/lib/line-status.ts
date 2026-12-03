/**
 * The line's state in plain words, for the menu's foot and the top of Calls. Pure, no imports, so the server tests
 * check it too. "Answering" only once a test proved calls reach Otto: picking a choice is not the same as forwarding.
 * Text alerts being off is shown separately, never folded into this label.
 */
export type LineTone = "on" | "pending" | "paused" | "warning"

export interface LineStatusInput {
  preview: boolean
  viewer: { status: string }
  shop: { paused: boolean; pausedForBilling: boolean }
  billing?: { status: string }
  /** Paid or complimentary (the server's hasPlanAccess). Older callers leave it out. */
  paid?: boolean
  onboarding?: { completed: boolean }
  line?: LineInput
}

export interface LineInput {
  number: string | null
  mode?: string
  confirmedAt: string | null
  check: { status: string; choice?: string | null; code?: string | null }
  business: { everyCallOn: boolean; update: unknown; superseded?: boolean; plan?: { on: string | null; retry?: string | null } | null; lastTest?: ProvenTest | null; /** The shop's own number, once given. */ number?: string | null }
}

/** The last passed test for today's choice, as the server stores it (business.lastTest). */
export interface ProvenTest { mode: "every-call" | "ring-first"; at: string; rangSeconds: number | null; timed?: boolean }

/**
 * A finished test that was for another choice or code (the owner switched since): it says nothing about today's
 * setup, so it is neither shown nor counted as a failure. Tests from before choices were recorded are never stale.
 */
export function staleCheck(line: LineInput): boolean {
  const { status, choice, code } = line.check
  if (!choice || status === "calling" || status === "passed" || status === "idle") return false
  const today = line.mode === "always" ? "every-call" : "ring-first"
  // Ring first that never rang moved the code on (Try this code instead, or help): that result is still today's. So
  // is a combined code that went to voicemail and moved on to the other code (Try this code instead).
  const retry = line.business.plan?.retry
  if (status === "forwards_all" && choice === today && today === "ring-first" && (retry === "instead" || retry === "help")) return false
  if (status === "voicemail" && choice === today && today === "ring-first" && retry === "instead") return false
  return choice !== today || (code ?? null) !== (line.business.plan?.on ?? null)
}

/** The last test's result as it counts today: a stale one reads as no test. */
export function checkStatus(line: LineInput): string {
  return staleCheck(line) ? "idle" : line.check.status
}

export interface LineStatus { tone: LineTone; label: string; detail: string; to: string }

/**
 * Forwarding is on: a test reached Otto and no later test failed or disproved it (the same rule as the setup screens,
 * the Settings forwarding card and the menu's foot: one source).
 */
export function forwardingOn(line: LineInput | undefined): boolean {
  return Boolean(line?.confirmedAt) && !line!.business.superseded && ["idle", "passed", "calling"].includes(checkStatus(line!))
}

/**
 * Setup's last step is really finished: calls reach Otto, or the new line waits on carrier approval with the business
 * number saved (nothing is left the owner can do yet; setup's "Finish setup"). Never after "Skip for now" (walk 12-03:
 * "You're set" and "All set" beside "Otto won't get calls until this is on").
 */
export function setupFinished(line: LineInput | undefined): boolean {
  if (!line) return false
  return forwardingOn(line) || (!line.number && Boolean(line.business.number))
}

/**
 * The success line once today's choice is tested and working (walk 13: "where is the success icon?"), on the
 * forwarding card and the Settings row. Callers show it only when the server's own test proved today's choice.
 */
export function doneLine(mode: string | undefined): string {
  return mode === "always" ? "Done. Otto now answers every call." : "Done. Your phone rings first, then Otto answers."
}

/** "Otto answers every call" or "Ring my phone first": the owner's choice today, in their words. */
export function choiceName(mode: string | undefined): string {
  return mode === "always" ? "Otto answers every call" : "Ring my phone first"
}

/**
 * Today's choice has no test of its own yet: the owner switched choices (a new code to dial), or a later test
 * disproved the last pass. Shown as "Not tested yet for <choice>", never as an old green "Forwarding works".
 */
export function untestedChoice(line: LineInput | undefined): boolean {
  if (!line?.number || !line.business.plan) return false
  return (Boolean(line.business.update) || Boolean(line.business.superseded)) && checkStatus(line) === "idle"
}

/**
 * The other choice the latest test was for, in the owner's words, when a later test for it disproved the last pass
 * (walk 12: every call passed, then a ring-first test, and the card said every call was never tested). Null otherwise.
 */
export function lastTestWasFor(line: LineInput | undefined): string | null {
  const last = line?.check.choice
  if (!line?.business.superseded || (last !== "every-call" && last !== "ring-first")) return null
  const today = line.mode === "always" ? "every-call" : "ring-first"
  return last === today ? null : choiceName(last === "every-call" ? "always" : "overflow")
}

/** The card's pill for untestedChoice: "Not tested yet for <choice>", or which choice the last test was for. */
export function untestedLine(line: LineInput): string {
  const other = lastTestWasFor(line)
  return other ? `Test again: your last test was for ${other}` : `Not tested yet for ${choiceName(line.mode)}`
}

/**
 * Setup's forwarding step is finished: the last test passed for today's choice, with no change waiting on a new
 * code. The same rule moves setup on to "You're set" and shows its counter complete.
 */
export function setupProven(line: LineInput | undefined): boolean {
  return Boolean(line?.confirmedAt) && line!.check.status === "passed" && !line!.business.update
}

/** Setup's step 3 while the new number is approved (src/http/app.ts, the activation's "waiting" message), short. */
export const LINE_ON_ITS_WAY = "Your Call Otto number is on its way. We’ll turn it on the moment it clears."
/** The complimentary review account: no card and no phone line, ever. */
export const COMP_NO_LINE = "Complimentary account: no card and no phone line."
// No card has gone in yet: nothing started, or free creator access that ended. Never a paid shop's or a payment's.
const NO_CARD_YET = new Set(["none", "not_started", "creator_ended"])

/**
 * The line isn't on yet (the owner account isn't active). Walk 12-03: a paid shop whose line was still being set up
 * read "Add your card", a false thing to say about money. "Add your card" only when no card has gone in; paid (or a
 * card already in: active, trialing) says the line is on its way; free creator access has no card at all.
 */
function settingUpDetail(data: LineStatusInput): string {
  const billing = data.billing?.status ?? "none"
  if (billing === "creator") return "Finish setup and your line turns on."
  // The complimentary review account never gets a number (the server never provisions one): no promise of one.
  // Before "paid", which counts complimentary access too.
  if (billing === "comp") return COMP_NO_LINE
  if (data.paid || billing === "active" || billing === "trialing") return LINE_ON_ITS_WAY
  if (NO_CARD_YET.has(billing)) return "Add your card and your line turns on right away."
  // A payment still going through, or anything else: no claim about the card either way.
  return "Finish setup and your line turns on."
}

export function lineStatus(data: LineStatusInput): LineStatus {
  const forward = "/app/start?step=forward"
  if (data.preview) return { tone: "on", label: "Answering every call", detail: "Call Otto answers every call to your business number.", to: "/demo" }
  if (data.viewer.status !== "active") return { tone: "pending", label: "Setting up your line", detail: settingUpDetail(data), to: "/app/start" }
  if (data.shop.pausedForBilling) return { tone: "warning", label: "Paused for billing", detail: "Update your card in Plan and billing to turn answering back on.", to: "/app/settings/plan" }
  if (data.shop.paused) return { tone: "paused", label: "Answering paused", detail: "Call Otto isn’t answering. Turn it back on in How calls are answered.", to: "/app/settings/answering" }
  const line = data.line
  if (!line?.number) return { tone: "pending", label: "Setting up your line", detail: "We turn it on as soon as it’s approved and let you know.", to: "/app/start" }
  // Calls reach Otto, but not the way the owner picked: our test found every call forwarded, or the phone ringing first.
  const status = checkStatus(line)
  if (line.confirmedAt && status === "forwards_all") return { tone: "pending", label: "Dial your new code", detail: "Every call goes to Otto until you do.", to: forward }
  // Every call can be the iPhone's Settings switch, not a code: "Finish your change" fits both.
  if (line.confirmedAt && status === "rings_first") return { tone: "pending", label: "Finish your change", detail: "Your phone still rings first.", to: forward }
  // A later test disproved the last pass (walk 11-30: "Answering every call" after ring-first tests rang the phone).
  if (line.confirmedAt && line.business.superseded && untestedChoice(line)) {
    const other = lastTestWasFor(line)
    return other ? { tone: "pending", label: "Test again", detail: `Your last test was for ${other}.`, to: forward } : { tone: "pending", label: "Not tested yet", detail: `Test ${choiceName(line.mode)}.`, to: forward }
  }
  if (!forwardingOn(line)) return { tone: "pending", label: "Not getting calls yet", detail: "Finish forwarding.", to: forward }
  // A saved change still waiting on its code: never "finish setup" to an owner long done with it (walk 12).
  if (line.business.update) return { tone: "pending", label: line.business.plan?.on ? "Dial your new code" : "Finish your change", detail: "Until you do, calls still work the old way.", to: forward }
  if (line.business.everyCallOn) return { tone: "on", label: "Answering every call", detail: "Your phone won’t ring for these.", to: "/app/settings/answering" }
  return { tone: "on", label: "Answering calls you miss", detail: "Your phone rings first.", to: "/app/settings/answering" }
}

/**
 * What the All set screen says the test call proved (walk 11-30: setup moves on by itself after a pass, so say it
 * worked). Only from a stored passed test for today's choice while forwarding is on; otherwise null, never a claim.
 * "Won't ring" only when our own timed call showed it; a test from another phone only shows calls reach Otto.
 */
export function provenTestLine(line: LineInput | undefined): string | null {
  const test = line?.business.lastTest
  if (!line || !test || line.business.update || !forwardingOn(line)) return null
  if (test.mode === "every-call") return test.timed ? "Otto answered every call, and your phone didn’t ring." : "Your test call reached Otto."
  return test.rangSeconds ? `Your phone rang about ${test.rangSeconds} seconds, then Otto answered.` : "A call you didn’t answer went to Otto."
}
