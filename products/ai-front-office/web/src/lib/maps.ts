/**
 * "Map" on a call, in the Call Otto app: the owner's own maps app. iPhone: Google Maps, Waze (each only when
 * installed; Google Maps also works on the web) or Apple Maps, picked once and remembered on this phone. Android:
 * geo:, so the phone's default maps app opens. Pure helpers here; the native calls are in openAddressInMaps.
 */
export type MapsApp = "google" | "waze" | "apple"

export const MAPS_LABEL: Record<MapsApp, string> = { google: "Google Maps", waze: "Waze", apple: "Apple Maps" }

const KEY = "otto.mapsApp"

/** Where each app opens an address. Google Maps without its app: its web page (it opens the app when installed). */
export function mapsAppUrl(app: MapsApp, address: string, installed = true): string {
  const query = encodeURIComponent(address)
  if (app === "google") return installed ? `comgooglemaps://?q=${query}` : `https://www.google.com/maps/search/?api=1&query=${query}`
  if (app === "waze") return `waze://?q=${query}&navigate=yes`
  return `https://maps.apple.com/?q=${query}`
}

interface KeyStore { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }

function store(): KeyStore | null {
  try { return (globalThis as { localStorage?: KeyStore }).localStorage ?? null } catch { return null }
}

export function rememberedMapsApp(): MapsApp | null {
  const value = store()?.getItem(KEY)
  return value === "google" || value === "waze" || value === "apple" ? value : null
}

export function rememberMapsApp(app: MapsApp | null): void {
  const target = store()
  if (!target) return
  if (app) target.setItem(KEY, app)
  else target.removeItem(KEY)
}

/** The choices on this phone, in order: Google Maps always (app or web), Waze only when installed, Apple Maps. */
export function mapsChoices(installed: { google: boolean; waze: boolean }): Array<{ app: MapsApp; installed: boolean }> {
  return [{ app: "google", installed: installed.google }, ...(installed.waze ? [{ app: "waze" as const, installed: true }] : []), { app: "apple", installed: true }]
}

/** The remembered pick when it can still open here, else null (ask again: Waze was removed, say). */
export function pickedMapsApp(remembered: MapsApp | null, installed: { google: boolean; waze: boolean }): MapsApp | null {
  if (!remembered) return null
  return remembered === "waze" && !installed.waze ? null : remembered
}
