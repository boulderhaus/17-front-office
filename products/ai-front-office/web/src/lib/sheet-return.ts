/**
 * Reads the link the iPhone app's sheet closed on (lib/handoff.ts). Pure, so it is tested without the app
 * (tests/app-handoff.test.ts). The native side already checked the scheme, the place and the state.
 */
export interface SheetResult {
  /** success: paid; cancel: Stripe's back link; done: nothing to pay (go to `to`); closed: the owner closed the sheet. */
  status: "success" | "cancel" | "done" | "closed"
  sessionId: string | null
  to: string | null
}

const CLOSED: SheetResult = { status: "closed", sessionId: null, to: null }

/** Reads the return link the native side accepted. Anything unexpected reads as the sheet being closed. */
export function readSheetReturn(link: string | undefined | null): SheetResult {
  if (!link) return CLOSED
  let url: URL
  try { url = new URL(link) } catch { return CLOSED }
  if (url.protocol !== "callotto:" || (url.hostname !== "checkout" && url.hostname !== "billing")) return CLOSED
  const status = url.searchParams.get("status")
  if (status !== "success" && status !== "cancel" && status !== "done") return CLOSED
  const session = url.searchParams.get("session_id")
  const to = url.searchParams.get("to")
  return {
    status,
    sessionId: session && /^cs_[A-Za-z0-9_]{1,200}$/.test(session) ? session : null,
    to: to && /^\/app(?:[/?#]\S*)?$/.test(to) ? to : null,
  }
}


/**
 * The card step's button words. In the iPhone app that opens Safari (phase 3) it says where it goes: "Pay $24.50 on
 * callotto.co", with "Opens Safari. Secure checkout by Stripe." under it. `amount`: today's charge, or null for none.
 */
export function payLabel(amount: string | null, safari: boolean): string {
  const what = amount ? `Pay ${amount}` : "Add card"
  return safari ? `${what} on callotto.co` : what
}
