import { Capacitor } from "@capacitor/core"
import { App } from "@capacitor/app"
import { PushNotifications } from "@capacitor/push-notifications"
import { api } from "@/lib/api"

/**
 * The Call Otto phone app (products/owner-mobile): this same web app inside a native shell, with native call alerts
 * (APNs on iPhone, FCM on Android), a tap on an alert opening that call, and emailed links opening in the app.
 * Everything here is a no-op in a browser.
 */
export type NativePlatform = "ios" | "android"

export function nativePlatform(): NativePlatform | null {
  if (!Capacitor.isNativePlatform()) return null
  const platform = Capacitor.getPlatform()
  return platform === "ios" || platform === "android" ? platform : null
}

export function isNativeApp(): boolean {
  return nativePlatform() !== null
}

const TOKEN_KEY = "otto.nativePushToken"

function localStore(): Storage | null {
  try { return window.localStorage } catch { return null }
}

export function rememberedNativeToken(): string | null {
  return localStore()?.getItem(TOKEN_KEY) ?? null
}

function rememberToken(token: string | null) {
  const store = localStore()
  if (!store) return
  if (token) store.setItem(TOKEN_KEY, token)
  else store.removeItem(TOKEN_KEY)
}

/** Only our own pages: a path inside the owner app or the emailed sign-in link. */
export function appPathFrom(value: unknown, origin: string): string | null {
  if (typeof value !== "string" || !value) return null
  let url: URL
  try { url = new URL(value, origin) } catch { return null }
  if (url.origin !== origin) return null
  const path = `${url.pathname}${url.search}`
  return /^\/(?:app(?:\/|$|\?)|login\/link(?:\?|$))/.test(path) && !path.includes("//") ? path : null
}

/** The phone's push token, after asking iOS or Android for permission when it hasn't been asked yet. */
async function pushToken(ask: boolean): Promise<string | "denied"> {
  let permission = await PushNotifications.checkPermissions()
  if (permission.receive === "prompt" || permission.receive === "prompt-with-rationale") {
    if (!ask) return "denied"
    permission = await PushNotifications.requestPermissions()
  }
  if (permission.receive !== "granted") return "denied"
  if (nativePlatform() === "android") {
    // Urgent calls ring through on their own channel; the owner can tune each in Android's settings.
    await PushNotifications.createChannel({ id: "urgent", name: "Urgent calls", description: "Emergencies and callers who need you now", importance: 5, visibility: 1, vibration: true })
    await PushNotifications.createChannel({ id: "calls", name: "Calls", description: "Every call Otto takes", importance: 4, visibility: 0, vibration: true })
  }
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => { void cleanup(); reject(new Error("This phone didn’t answer. Try again in a moment.")) }, 15_000)
    const handles = Promise.all([
      PushNotifications.addListener("registration", ({ value }) => { void cleanup(); resolve(value) }),
      PushNotifications.addListener("registrationError", () => { void cleanup(); reject(new Error("This phone couldn’t turn on alerts. Try again in a moment.")) }),
    ])
    const cleanup = async () => {
      window.clearTimeout(timer)
      for (const handle of await handles) await handle.remove()
    }
    void handles.then(() => PushNotifications.register()).catch((error: unknown) => { void cleanup(); reject(error) })
  })
}

/** Turn on alerts for this phone: ask, get the token, save it on our side. "denied" when the owner said no. */
export async function turnOnNativeAlerts(ask = true): Promise<"on" | "denied"> {
  const platform = nativePlatform()
  if (!platform) return "denied"
  const token = await pushToken(ask)
  if (token === "denied") return "denied"
  await api("/api/app/push/native/register", { method: "POST", body: { platform, token } })
  rememberToken(token)
  return "on"
}

export async function turnOffNativeAlerts(): Promise<void> {
  const token = rememberedNativeToken()
  if (token) await api("/api/app/push/native/unregister", { method: "POST", body: { token } })
  rememberToken(null)
}

/** "on", "off", or "blocked" (the owner said no, or turned it off in the phone's Settings). */
export async function nativeAlertsState(): Promise<"on" | "off" | "blocked"> {
  const permission = await PushNotifications.checkPermissions()
  if (permission.receive === "denied") return "blocked"
  return permission.receive === "granted" && rememberedNativeToken() ? "on" : "off"
}

/**
 * Once the dashboard says the app's alerts are available: a phone that already said yes re-sends its token (tokens
 * change after a restore or reinstall). Quiet: no prompt, no toast.
 */
export async function refreshNativeAlerts(): Promise<void> {
  if (!isNativeApp() || !rememberedNativeToken()) return
  if ((await PushNotifications.checkPermissions()).receive !== "granted") return
  await turnOnNativeAlerts(false).catch(() => undefined)
}

let started = false

/**
 * Wire the app's native events once, as early as possible, so a tap on an alert that launched the app still opens
 * its call. navigate: client-side navigation for owner-app paths; anything else loads the page.
 */
export function startNativeApp(navigate: (path: string) => void): void {
  if (started || !isNativeApp()) return
  started = true
  document.documentElement.classList.add("native-app")
  const go = (value: unknown) => {
    const path = appPathFrom(value, window.location.origin)
    if (!path) return
    if (path.startsWith("/app")) navigate(path)
    else window.location.assign(path)
  }
  // A tap on a call alert: that call's card.
  void PushNotifications.addListener("pushNotificationActionPerformed", ({ notification }) => go(notification.data?.url))
  // An alert while the app is open: iOS and Android show the banner; the lists refresh underneath it.
  void PushNotifications.addListener("pushNotificationReceived", () => window.dispatchEvent(new Event("otto:refresh")))
  // An emailed sign-in link or call link (universal links / app links).
  void App.addListener("appUrlOpen", ({ url }) => go(url))
  // Back from the background: fresh calls.
  void App.addListener("resume", () => window.dispatchEvent(new Event("otto:refresh")))
  // Signing out stops this phone's alerts first, so a phone handed on doesn't keep getting the shop's calls.
  document.addEventListener("click", (event) => {
    const link = (event.target as Element | null)?.closest?.("a[href='/logout']")
    if (!link || !rememberedNativeToken()) return
    event.preventDefault()
    void Promise.race([turnOffNativeAlerts().catch(() => undefined), new Promise((resolve) => window.setTimeout(resolve, 2_500))])
      .finally(() => window.location.assign("/logout"))
  }, true)
}
