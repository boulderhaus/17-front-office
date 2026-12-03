/**
 * The Text button's sms: link. The words come from the server (src/domain/owner-text-draft.ts, ApiCall.textDraft),
 * the only place drafts are written; this only puts them where each phone reads them.
 */

/**
 * iPhone (iOS 8 and later) reads the body after "&", Android after "?" (RFC 5724). Picked by the browser's
 * user agent; anything that isn't an Apple phone or tablet gets the standard "?".
 */
export function smsHref(phone: string, body: string, userAgent: string, touchMac = false): string {
  const apple = /iPhone|iPad|iPod/.test(userAgent) || touchMac
  return `sms:${phone}${apple ? "&" : "?"}body=${encodeURIComponent(body)}`
}
