import { AppLauncher } from "@capacitor/app-launcher"
import { mapsAppUrl, mapsChoices, pickedMapsApp, rememberedMapsApp, rememberMapsApp, type MapsApp } from "@/lib/maps"

/** Which maps apps this iPhone has (Info.plist lists comgooglemaps and waze for this check). */
export async function installedMapsApps(): Promise<{ google: boolean; waze: boolean }> {
  const can = async (url: string) => (await AppLauncher.canOpenUrl({ url }).catch(() => ({ value: false }))).value
  const [google, waze] = await Promise.all([can("comgooglemaps://"), can("waze://")])
  return { google, waze }
}

export async function openAddressWith(app: MapsApp, address: string, installed: { google: boolean; waze: boolean }): Promise<void> {
  rememberMapsApp(app)
  await AppLauncher.openUrl({ url: mapsAppUrl(app, address, app === "google" ? installed.google : true) })
}

export interface MapsChoiceRequest { address: string; choices: ReturnType<typeof mapsChoices>; installed: { google: boolean; waze: boolean } }

/** Map on a call (iPhone app): the remembered app, or the quick choice (MapsChooserHost) the first time. */
export async function openAddressInMaps(address: string): Promise<void> {
  const installed = await installedMapsApps()
  const picked = pickedMapsApp(rememberedMapsApp(), installed)
  if (picked) return openAddressWith(picked, address, installed)
  window.dispatchEvent(new CustomEvent<MapsChoiceRequest>("otto:maps-choose", { detail: { address, choices: mapsChoices(installed), installed } }))
}
