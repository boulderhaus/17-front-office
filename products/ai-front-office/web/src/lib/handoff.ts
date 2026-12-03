import { registerPlugin } from "@capacitor/core"
import { api } from "@/lib/api"
import { nativePlatform } from "@/lib/native"
import { readSheetReturn, type SheetResult } from "@/lib/sheet-return"

/**
 * Paying and billing in the iPhone app (walk 12-02, Brock): the app charges nothing itself. It asks the server for a
 * one-time handoff (src/http/app-handoff.ts) and opens it in its private sign-in sheet (OttoShell.openSecure in
 * products/owner-mobile/ios/App/App/OttoShell.swift): Stripe Checkout for the card step, the web billing pages
 * (signed in, inside the sheet only) for the plan, card and add-ons. The sheet closes on its own return link
 * (callotto://checkout/done or callotto://billing/done, checked against the state the app made for that opening),
 * or when the owner taps Cancel. Browsers and Android keep the plain web pages.
 */
interface OttoShellPlugin {
  openSecure(options: { url: string }): Promise<{ url?: string; cancelled: boolean }>
}

const OttoShell = registerPlugin<OttoShellPlugin>("OttoShell")

export type SheetPage = "checkout" | "billing" | "chase" | "recordings"

export { readSheetReturn, type SheetResult } from "@/lib/sheet-return"

/** The iPhone app opens these in its sheet; everywhere else they're ordinary web pages. */
export function usesSheet(): boolean {
  return nativePlatform() === "ios"
}

/** Opens one page in the sheet and waits for it to close. */
export async function openSheet(page: SheetPage, extra: { plan?: string; unlimited?: boolean } = {}): Promise<SheetResult> {
  const { url } = await api<{ url: string }>("/api/app/handoff", { method: "POST", body: { next: page, ...extra } })
  const result = await OttoShell.openSecure({ url })
  return result.cancelled ? readSheetReturn(null) : readSheetReturn(result.url)
}
