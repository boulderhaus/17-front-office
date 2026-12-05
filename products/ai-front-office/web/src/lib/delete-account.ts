import { forwardingOffInstruction } from "../../../src/domain/forwarding.js"

/**
 * Settings › Your data › Delete your account: the typed confirmation, checked here before anything is sent (the
 * server checks the same way), and its problem worded for the boxes on screen. Walk 12-03: a wrong word sent the
 * form, the page came back at the top with the error below the fold, and it said "the first box" when there was one.
 */
export function deleteConfirmed(typed: string): boolean {
  return typed.trim().toLowerCase() === "delete"
}

/** "Type DELETE in the first box." only when the password box is shown too. */
export function deleteConfirmProblem(passwordShown: boolean): string {
  return passwordShown ? "Type DELETE in the first box." : "Type DELETE in the box."
}

/**
 * Deleting gives the Otto number back, so an owner who forwarded their business phone to it must turn forwarding
 * off or their customers ring a dead number. The same line the billing-lapse text uses; null for a shop that never
 * set up a line (nothing was forwarded).
 */
export function deleteForwardingNote(line: { number: string | null; business: { number: string | null; carrier: { family: "verizon" | "gsm" | "office" | "unknown"; name?: string | null } | null } } | undefined): string | null {
  if (!line?.number || !line.business.number) return null
  return forwardingOffInstruction(line.business.carrier?.family ?? null, line.business.carrier?.name)
}
