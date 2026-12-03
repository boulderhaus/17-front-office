import { useEffect, useRef } from "react"
import { registerPlugin, type PluginListenerHandle } from "@capacitor/core"
import { App } from "@capacitor/app"
import { api } from "@/lib/api"
import { nativePlatform } from "@/lib/native"
import { readSheetReturn, type SheetResult } from "@/lib/sheet-return"

/**
 * Paying and billing in the iPhone app: the app charges nothing itself, and (phase 3, App Review 3.1.1) no money page is
 * ever shown inside it. It asks the server for a one-time handoff (src/http/app-handoff.ts) and opens it in Safari
 * (OttoShell.openInSafari in products/owner-mobile/ios/App/App/OttoShell.swift, build 3): Stripe Checkout for the
 * card step, the billing-only page for the plan, card and add-ons. The native side keeps one pending opening (its
 * random state, 30 minutes, single use) and only a callotto:// return carrying that state reaches here, as
 * "otto:money-return". Coming back by hand instead sends "otto:money-resume" while the opening is pending.
 *
 * Build 2 has no openInSafari: it falls back to its private sign-in sheet (openSecure), which resolves with the return.
 * Browsers and Android keep the plain web pages.
 */
interface OttoShellPlugin {
  openSecure(options: { url: string }): Promise<{ url?: string; cancelled: boolean }>
  openInSafari(options: { url: string; kind: MoneyKind }): Promise<{ opened: boolean }>
  pendingSafari(): Promise<{ kind: MoneyKind | null }>
  endSafari(): Promise<void>
  addListener(event: "safariReturn", listener: (data: { url: string }) => void): Promise<PluginListenerHandle>
}

const OttoShell = registerPlugin<OttoShellPlugin>("OttoShell")

export type SheetPage = "checkout" | "billing" | "chase" | "recordings"
/** What came back: checkout (the card step) or billing (Plan and billing, an add-on). */
export type MoneyKind = "checkout" | "billing"

export { readSheetReturn, type SheetResult } from "@/lib/sheet-return"

/** The iPhone app opens these outside the app; everywhere else they're ordinary web pages. */
export function usesSheet(): boolean {
  return nativePlatform() === "ios"
}

/** Capacitor's list of the native methods this build has. */
function nativeMethods(): string[] {
  const headers = (window as unknown as { Capacitor?: { PluginHeaders?: Array<{ name: string; methods?: Array<{ name: string }> }> } }).Capacitor?.PluginHeaders ?? []
  return headers.find((header) => header.name === "OttoShell")?.methods?.map((method) => method.name) ?? []
}

/** Build 3 and later: money pages open in Safari. Build 2: its sheet. */
export function opensInSafari(): boolean {
  return usesSheet() && nativeMethods().includes("openInSafari")
}

export const kindOf = (page: SheetPage): MoneyKind => (page === "checkout" ? "checkout" : "billing")

/** Opens one page: in Safari (resolves once Safari is open), or on build 2 in the sheet (resolves when it closes). */
export async function openMoneyPage(page: SheetPage, extra: { plan?: string; unlimited?: boolean } = {}): Promise<{ via: "safari" } | { via: "sheet"; result: SheetResult }> {
  const { url } = await api<{ url: string }>("/api/app/handoff", { method: "POST", body: { next: page, ...extra } })
  if (opensInSafari()) {
    const target = new URL(url)
    target.searchParams.set("via", "safari")
    const { opened } = await OttoShell.openInSafari({ url: target.toString(), kind: kindOf(page) })
    if (!opened) throw new Error("Safari didn’t open. Please try again.")
    return { via: "safari" }
  }
  const result = await OttoShell.openSecure({ url })
  return { via: "sheet", result: result.cancelled ? readSheetReturn(null) : readSheetReturn(result.url) }
}

/** The pending opening is finished (paid and confirmed here): a later return link for it is ignored. */
export function endMoneyOpening(): void {
  if (opensInSafari()) void OttoShell.endSafari().catch(() => undefined)
}

export interface MoneyReturn { kind: MoneyKind; result: SheetResult }

let listening = false
// A return that came in before its screen was on (the app launched by the link): the screen takes it when it mounts.
let unclaimed: MoneyReturn | null = null
/**
 * Once, at start: a valid return link (the native side checked its state) and coming back to the app while an
 * opening is pending become window events the screens listen for (useMoneyReturns).
 */
export function startMoneyReturns(): void {
  if (listening || !opensInSafari()) return
  listening = true
  void OttoShell.addListener("safariReturn", ({ url }) => {
    let kind: MoneyKind | null = null
    try { const host = new URL(url).hostname; kind = host === "checkout" || host === "billing" ? host : null } catch { kind = null }
    if (!kind) return
    unclaimed = { kind, result: readSheetReturn(url) }
    window.dispatchEvent(new CustomEvent<MoneyReturn>("otto:money-return", { detail: unclaimed }))
  })
  void App.addListener("resume", () => {
    void OttoShell.pendingSafari().then(({ kind }) => {
      if (kind) window.dispatchEvent(new CustomEvent<MoneyKind>("otto:money-resume", { detail: kind }))
    }).catch(() => undefined)
  })
}

/** A screen's handlers for its kind of opening: the return link, and coming back by hand while it's pending. */
export function useMoneyReturns(kind: MoneyKind, handlers: { onReturn: (result: SheetResult) => void; onResume: () => void }): void {
  const latest = useRef(handlers)
  useEffect(() => { latest.current = handlers })
  useEffect(() => {
    const take = (detail: MoneyReturn | null | undefined) => {
      if (detail?.kind !== kind) return
      unclaimed = null
      latest.current.onReturn(detail.result)
    }
    const returned = (event: Event) => take((event as CustomEvent<MoneyReturn>).detail)
    const resumed = (event: Event) => { if ((event as CustomEvent<MoneyKind>).detail === kind) latest.current.onResume() }
    // On mount: a return that arrived first, else an opening still pending (the app was closed while in Safari).
    if (unclaimed?.kind === kind) take(unclaimed)
    else if (opensInSafari()) void OttoShell.pendingSafari().then((pending) => { if (pending.kind === kind) latest.current.onResume() }).catch(() => undefined)
    window.addEventListener("otto:money-return", returned)
    window.addEventListener("otto:money-resume", resumed)
    return () => {
      window.removeEventListener("otto:money-return", returned)
      window.removeEventListener("otto:money-resume", resumed)
    }
  }, [kind])
}
