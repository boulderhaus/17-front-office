/**
 * Sheet mode (walk 12-03): the iPhone app opens Plan and billing, Chase or Call recordings on callotto.co in its own
 * sheet (lib/handoff.ts, src/http/app-handoff.ts). There the page shows alone, with Done: no app header, menu, bell
 * or account, and no way to the rest of the app. Done closes the sheet through /handoff/done with that opening's
 * state, so the app closes it on its own checked return link and refreshes.
 *
 * Only the server decides it: the dashboard's `sheet`, which only a session made by GET /handoff carries (signed into
 * the session itself). An address or a query parameter never turns it on, so a browser keeps its navigation.
 */
export type SheetModePage = "billing" | "chase" | "recordings"
export interface SheetMode { page: SheetModePage; state: string }

/** The one page each sheet shows. */
export const SHEET_PATHS: Record<SheetModePage, string> = { billing: "/app/sheet/billing", chase: "/app/sheet/chase", recordings: "/app/sheet/recordings" }
/** Outside the sheet, a sheet address opens the normal page instead. */
export const SHEET_FALLBACKS: Record<SheetModePage, string> = { billing: "/app/settings/plan", chase: "/app/settings/answering#chase", recordings: "/app/settings/business#call-recordings" }
export const SHEET_TITLES: Record<SheetModePage, string> = { billing: "Plan and billing", chase: "Chase", recordings: "Call recordings" }

/** The dashboard's `sheet`, checked: a known page and a 32-hex state, else null. */
export function readSheetMode(value: unknown): SheetMode | null {
  if (!value || typeof value !== "object") return null
  const { page, state } = value as Record<string, unknown>
  if ((page !== "billing" && page !== "chase" && page !== "recordings") || typeof state !== "string" || !/^[0-9a-f]{32}$/.test(state)) return null
  return { page, state }
}

/** Done: back to the app through the server's return page, which checks the state again. */
export function sheetDoneHref(sheet: SheetMode): string {
  return `/handoff/done?kind=billing&status=done&state=${sheet.state}`
}

/** A sheet address (/app/sheet/billing and the like): its page, else null. */
export function sheetPageOfPath(pathname: string): SheetModePage | null {
  const page = /^\/app\/sheet\/(billing|chase|recordings)\/?$/.exec(pathname)?.[1]
  return page ? page as SheetModePage : null
}

/**
 * Where the app must go instead of `pathname`, or null to stay. In the sheet: always its own page (Stripe's pages
 * come back with ?billing= or ?card=, which stay). Outside it: a sheet address goes to the normal page.
 */
export function sheetRedirect(pathname: string, search: string, sheet: SheetMode | null): string | null {
  const asked = sheetPageOfPath(pathname)
  if (sheet) return asked === sheet.page ? null : `${SHEET_PATHS[sheet.page]}${search}`
  return asked ? SHEET_FALLBACKS[asked] : null
}
