/**
 * What still reaches the owner when alerts on this phone or computer can't (blocked, not supported, or a tap that
 * failed). Walk 12 (P1): the card said "Texts and emails still work" to an owner with texts off, who then expected a
 * text for each call. Say only what is true: texts when they are on and approved, the email for each call when it goes.
 */
export interface AlertReach {
  /** A text for each call reaches the owner: texts are approved, the owner opted in, and "Text me about each new call" is on. */
  texts: boolean
  /** An email for each call reaches the owner (email is set up, and the each-call alerts are on). */
  email: boolean
  /** Texts can be turned on here (approved for sending), so a link to turn them on is worth showing. */
  textsAvailable: boolean
}

export function stillReaches(reach: AlertReach): string | null {
  if (reach.texts && reach.email) return "Texts and emails still work."
  if (reach.texts) return "Texts still work."
  if (reach.email) return "You still get an email for each call."
  return null
}

/** Show "Turn on texts" next to that line: texts are off but could be on. */
export function offerTexts(reach: AlertReach): boolean {
  return !reach.texts && reach.textsAvailable
}

/** Alerts on this phone, as the phone app reads them (lib/native nativeAlertsState). */
export type PhoneAlerts = "on" | "off" | "ready" | "blocked"

/**
 * The Settings list's Alerts row. In the phone app, whether this phone's notifications are on (walk 12-03: "Mobile
 * saved" while they were off); in a browser, whether the mobile for texts is saved, as before.
 */
export function alertsRowSummary(mobileSaved: boolean, phone: PhoneAlerts | null): string {
  if (phone) return phone === "on" ? "Notifications on" : "Notifications off"
  return mobileSaved ? "Mobile saved" : "No mobile yet"
}
